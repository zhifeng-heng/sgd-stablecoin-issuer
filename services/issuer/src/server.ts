/**
 * Issuer core: HTTP API, live event stream, and the wiring of every module.
 * The API is defined by shared/types.ts and shared/api-v1.ts and implemented here exactly
 * (the partner API under /v1 lives in v1.ts).
 */
import crypto from "node:crypto";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import type { CreatePartnerBody, PresenterPartner, PublicConfig } from "../../../shared/api-v1.ts";
import type { AppConfig, AppState, CreateCustomerBody, CreateRedemptionBody, SandboxNotice } from "../../../shared/types.ts";
import { ApiLog } from "./apiLog.ts";
import type { App } from "./app.ts";
import { Attestor } from "./attestor.ts";
import { StaffAuth, bearer, header } from "./auth.ts";
import { BankApiError, BankClient } from "./bankClient.ts";
import { Chain } from "./chain.ts";
import { loadConfig } from "./config.ts";
import type { IssuerConfig } from "./config.ts";
import { Controls } from "./controls.ts";
import { Customers } from "./customers.ts";
import { migrate, openDb } from "./db.ts";
import type { Db } from "./db.ts";
import { HttpError, errorForLog, errorMessage } from "./errors.ts";
import { EventBus, storySees } from "./events.ts";
import { Flows } from "./flows.ts";
import { startGasMetric } from "./gasMetric.ts";
import { Ledger } from "./ledger.ts";
import { Mints } from "./mints.ts";
import type { BankWebhookEvent } from "./mints.ts";
import { formatSgd } from "./money.ts";
import { docsHtml, openApiDocument } from "./openapi.ts";
import { PartnerWebhooks } from "./partnerWebhooks.ts";
import { Partners } from "./partners.ts";
import { PresenterKit } from "./presenter.ts";
import { Stories, type Story } from "./story.ts";
import { RateLimitedError, RateLimiter } from "./ratelimit.ts";
import { Recon } from "./recon.ts";
import { Redemptions } from "./redemptions.ts";
import { INTERNAL_ERROR, errorToResponse } from "./respond.ts";
import { FlowRunner } from "./runner.ts";
import { Sanctions } from "./sanctions.ts";
import * as S from "./schemas.ts";
import { openStream } from "./sse.ts";
import { Tracking } from "./tracking.ts";
import { Mutex, rpcHost } from "./util.ts";
import { parse, registerV1 } from "./v1.ts";
import { ChainWatcher } from "./watcher.ts";

const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/* ───────────── Startup helpers ───────────── */

/**
 * The trust account is opened at the bank once and remembered. The same record pins this database
 * to one contract deployment, so books kept for one chain are never continued against another.
 */
async function ensureTrustAccount(db: Db, bank: BankClient, config: IssuerConfig): Promise<string> {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM meta WHERE key = 'setup'");
  const saved = rows[0]
    ? ((typeof rows[0].value === "string" ? JSON.parse(rows[0].value) : rows[0].value) as {
        trustAccountId: string;
        chainId: number;
        contract: string;
      })
    : null;

  if (saved) {
    if (saved.chainId !== config.chain.id || saved.contract.toLowerCase() !== config.deployment.address.toLowerCase()) {
      throw new Error(
        `This database holds the books for contract ${saved.contract} on chain ${saved.chainId}, but the current deployment is ${config.deployment.address} on chain ${config.chain.id}. Start from clean data directories ("npm run demo" does) or point at the matching deployment.`,
      );
    }
    try {
      await bank.getAccount(saved.trustAccountId);
    } catch (error) {
      if (error instanceof BankApiError && (error.status === 404 || error.status === 403)) {
        throw new Error(
          `The bank does not know trust account ${saved.trustAccountId}. The bank's data and the issuer's data are out of step; start both from clean data directories.`,
        );
      }
      throw error;
    }
    return saved.trustAccountId;
  }

  const account = await bank.openTrustAccount(config.bank.trustAccountOwnerName);
  await db.query("INSERT INTO meta (key, value) VALUES ('setup', $1::jsonb)", [
    JSON.stringify({ trustAccountId: account.id, chainId: config.chain.id, contract: config.deployment.address }),
  ]);
  return account.id;
}

function notices(config: IssuerConfig, chain: Chain): SandboxNotice[] {
  const blocks =
    config.chain.blockTimeSeconds >= 1
      ? `every ${config.chain.blockTimeSeconds} seconds`
      : `every ${Math.round(config.chain.blockTimeSeconds * 1000)} milliseconds`;
  return [
    {
      area: "bank",
      text: `The money is test money. "${config.bank.name}" is our own sandbox bank: a separate service with its own database, ledger and API, not a licensed bank. The issuer reaches it only through its HTTP API and signed webhooks, so a real bank can take its place.`,
    },
    {
      area: "chain",
      text: config.chain.isLocalDevnet
        ? `The chain is a local Hardhat devnet on this machine (chain id ${config.chain.id}). It is a real EVM mining a real block ${blocks}, but it is not a public network.`
        : config.chain.isKnownPublicChain
          ? `The chain is ${config.chain.name} (chain id ${config.chain.id}), a public test network. Tokens on it have no value. A step counts as done after ${config.chain.confirmations} confirmations.`
          : `The chain is ${config.chain.name} (chain id ${config.chain.id}), reached at its RPC, with a block ${blocks}. Treat it as a test network. A step counts as done after ${config.chain.confirmations} confirmations.`,
    },
    {
      area: "identity",
      text: "Sanctions screening is real: names and wallet addresses are checked against the OFAC SDN list downloaded from the U.S. Treasury. Identity document verification (KYC/KYB) is not included.",
    },
    {
      area: "keys",
      text: chain.usingDevKeys
        ? "The signing keys are Hardhat's public development keys, one per role, held in this process. They are not HSM or MPC custody and must never be used outside the local devnet."
        : "The signing keys are plain private keys read from environment variables, one per role. They are not HSM or MPC custody.",
    },
  ];
}

/* ───────────── Main ───────────── */

async function main() {
  const config = loadConfig();
  const log = (message: string) => console.log(message);
  const warn = (message: string) => console.warn(message);

  const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: path.join(config.dataDir, "pg"), schema: "issuer" });
  const ran = await migrate(db, config.migrationsDir);
  if (ran.length) log(`database (${db.kind}): migrations applied: ${ran.join(", ")}`);

  const chain = new Chain(config);
  await chain.verify();
  log(`chain ${config.chain.id} (${config.chain.name}) at ${rpcHost(config.chain.rpcUrl)}; ${config.token.symbol} contract ${chain.address}; ${config.chain.confirmations} confirmation(s) per step`);
  if (chain.watchClient !== chain.client) {
    log(`chain watcher reads blocks from ${rpcHost(config.chain.watchRpcUrl)}, ${config.chain.watchLogChunkBlocks} at a time; ${rpcHost(config.chain.rpcUrl)} stands in when it fails`);
  }

  const bank = new BankClient(config.bank.baseUrl, config.bank.apiKey);
  const trustAccountId = await ensureTrustAccount(db, bank, config);
  await bank.setWebhook(trustAccountId, config.bank.webhookUrl);
  log(`bank ${config.bank.baseUrl}: trust account ${trustAccountId}, webhooks to ${config.bank.webhookUrl}`);

  const bus = new EventBus(db);
  await bus.init();
  const sanctions = new Sanctions(config.sanctions, log);
  const auth = await StaffAuth.create(db, config);
  const presenter = new PresenterKit(db, config);
  const stories = new Stories(db);

  const app: App = {
    config,
    db,
    bus,
    chain,
    bank,
    sanctions,
    ledger: new Ledger(),
    tracking: new Tracking(config.trackingSecret, config.publicWebUrl),
    books: new Mutex(),
    trustAccountId,
    log,
    warn,
  };
  const runner = new FlowRunner(warn);
  const recon = new Recon(app);
  const watcher = new ChainWatcher(app);
  const customers = new Customers(app, runner);
  const attestor = new Attestor(app);
  const mints = new Mints(app, runner, customers, recon, attestor);
  const redemptions = new Redemptions(app, runner, customers, recon, attestor, mints);
  const controls = new Controls(app);
  const partners = new Partners(app, runner, customers);
  const apiLog = new ApiLog(app);
  const webhooks = new PartnerWebhooks(app, {
    mintView: (id, q) => mints.view(id, q),
    redemption: (id, q) => redemptions.get(id, q),
  });
  const flows = new Flows(app, mints, redemptions, customers, webhooks, apiLog);
  const limiter = new RateLimiter();

  await watcher.init();
  await recon.run(null, { emit: false });

  const appConfig = (): AppConfig => ({
    brand: { issuerName: config.token.issuerName, coinName: config.token.coinName },
    token: {
      name: config.token.name,
      symbol: config.token.symbol,
      decimals: config.token.decimals,
      address: chain.address,
      currency: "SGD",
    },
    chain: {
      id: config.chain.id,
      name: config.chain.name,
      rpcUrl: config.chain.publicRpcUrl,
      isLocalDevnet: config.chain.isLocalDevnet,
      blockTimeSeconds: config.chain.blockTimeSeconds,
      confirmations: config.chain.confirmations,
      explorerTxUrl: config.chain.explorerTxUrl,
      explorerAddressUrl: config.chain.explorerAddressUrl,
    },
    roles: chain.roles,
    policy: {
      dualApprovalThresholdCents: config.policy.dualApprovalThresholdCents,
      minMintCents: config.policy.minMintCents,
      maxMintCents: config.policy.maxMintCents,
      autoApproveMaxCents: config.policy.autoApproveMaxCents,
      redemptionApprovalThresholdCents: config.policy.redemptionApprovalThresholdCents,
      redemptionApproverId: config.policy.redemptionApproverId,
      mintIntentTtlSeconds: config.policy.mintIntentTtlSeconds,
      approvers: config.policy.approvers,
    },
    bank: { name: config.bank.name, baseUrl: config.bank.publicBaseUrl, trustAccountId },
    sanctions: sanctions.info(),
    notices: notices(config, chain),
  });

  const publicConfig = (): PublicConfig => {
    const full = appConfig();
    return {
      brand: full.brand,
      token: full.token,
      chain: full.chain,
      permitSpender: chain.roles.minter,
      policy: full.policy,
      bank: { name: full.bank.name, baseUrl: full.bank.baseUrl },
      notices: full.notices,
    };
  };

  async function buildState(): Promise<AppState> {
    // Events first: everything read afterwards is at least as new as `lastSeq`, so a client that
    // subscribes with ?since=lastSeq can never miss an update.
    const recent = await bus.recent(config.recentEventsLimit);
    const [token, trust, customerList, mintRequests, redemptionList, holders, reconciliation, ledger, keys] = await Promise.all([
      chain.tokenStats(),
      bank.getAccount(trustAccountId),
      customers.list(),
      mints.list(),
      redemptions.list(),
      watcher.holders(),
      recon.current(),
      app.ledger.summary(db, config.ledgerEntriesLimit),
      chain.keyHealth(),
    ]);
    return {
      config: appConfig(),
      token: {
        totalSupplyCents: token.totalSupplyCents,
        attestedReservesCents: token.attestedReservesCents,
        attestedAt: token.attestedAt,
        minterAllowanceCents: token.minterAllowanceCents,
        paused: token.paused,
      },
      bank: { trustBalanceCents: trust.account.balanceCents, asOf: trust.asOf },
      customers: customerList.map(Customers.plain),
      mintRequests,
      redemptions: redemptionList,
      holders,
      recon: reconciliation,
      ledger,
      latestBlock: watcher.latestBlock,
      recentEvents: recent.events,
      keys,
      lastSeq: recent.lastSeq,
    };
  }

  /**
   * The state a guided-demo story sees (story.ts): the issuer-wide totals everyone may see (cash,
   * supply, reconciliation, ledger balances, the signing keys), and only its own partners, payments,
   * ledger lines, holders and events. With no story yet, the totals alone.
   */
  async function buildStoryState(story: Story | null): Promise<AppState> {
    const full = await buildState();
    const mine = new Set(story?.customerIds ?? []);
    const mintRequests = full.mintRequests.filter((m) => mine.has(m.customerId));
    const redemptionList = full.redemptions.filter((r) => mine.has(r.customerId));
    const flows = new Set([...mintRequests.map((m) => m.id), ...redemptionList.map((r) => r.id)]);
    const roleAddresses = new Set(Object.values(chain.roles).map((a) => a.toLowerCase()));
    return {
      ...full,
      customers: full.customers.filter((c) => mine.has(c.id)),
      mintRequests,
      redemptions: redemptionList,
      holders: full.holders.filter((h) => (h.customerId !== null && mine.has(h.customerId)) || roleAddresses.has(h.address.toLowerCase())),
      ledger: { ...full.ledger, entries: full.ledger.entries.filter((e) => e.flowId !== null && flows.has(e.flowId)) },
      // Up to the same event as the rest of the snapshot: the stream carries on from full.lastSeq.
      recentEvents: await bus.forStory(0, [...mine], { limit: config.recentEventsLimit, until: full.lastSeq }),
    };
  }

  /* ───────────── HTTP ───────────── */

  const server = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: config.trustProxy });

  await server.register(cors, {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const normalised = origin.replace(/\/+$/, "");
      const allowed = config.corsOrigins.includes(normalised) || (!config.hosted && LOCALHOST_ORIGIN.test(origin));
      callback(null, allowed);
    },
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-approver-token", "x-admin-token", "x-presenter-code", "x-story-key", "idempotency-key", "last-event-id", "cache-control"],
    exposedHeaders: ["retry-after", "idempotent-replayed"],
    maxAge: 600,
  });

  // Keeps the exact bytes for webhook signature checks, and treats an empty JSON body as {}.
  server.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    (request as FastifyRequest & { rawBody?: string }).rawBody = body as string;
    try {
      done(null, body === "" ? {} : JSON.parse(body as string));
    } catch {
      done(new HttpError(400, "invalid_json", "The request body is not valid JSON."), undefined);
    }
  });

  server.setErrorHandler((error, request, reply) => {
    if (error instanceof RateLimitedError) reply.header("retry-after", String(error.retryAfterSeconds));
    const mapped = errorToResponse(error);
    if (mapped) return reply.status(mapped.status).send(mapped.body);
    console.error(`${request.method} ${request.url.split("?")[0]} failed: ${errorForLog(error)}`);
    return reply.status(500).send(INTERNAL_ERROR);
  });
  server.setNotFoundHandler((request, reply) =>
    reply.status(404).send({ error: "not_found", message: `No route ${request.method} ${request.url.split("?")[0]}` }),
  );

  server.get("/health", async () => ({
    ok: true,
    service: "issuer",
    database: db.kind,
    chainId: config.chain.id,
    contract: chain.address,
    sanctionsLoaded: sanctions.loaded,
    chainWatch: watcher.status,
    presenterMode: config.presenterMode,
    presenterKit: presenter.enabled,
    hosted: config.hosted,
    lastSeq: bus.lastSeq,
  }));

  /* ───────────── Staff logins ───────────── */

  server.post("/api/auth/login", async (request) => {
    limiter.hit(`login:${request.ip}`, config.rateLimits.loginPerIpPerMinute, "to log in from this address");
    const body = parse(S.loginBody, request.body);
    return auth.login(body.username, body.password);
  });
  server.get("/api/auth/me", async (request) => ({ user: await auth.requireStaff(request) }));
  server.post("/api/auth/logout", async (request) => {
    await auth.logout(bearer(request));
    return { ok: true as const };
  });

  /* ───────────── Presenter kit: one code instead of every password (presenter.ts) ───────────── */

  // A wrong code counts against the address like a wrong password; past the limit even a right one waits.
  const presenterGate = (request: FastifyRequest) => {
    const key = `presenter:${request.ip}`;
    limiter.check(key, config.rateLimits.loginPerIpPerMinute, "with a wrong presenter code from this address");
    try {
      presenter.require(request);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) limiter.count(key);
      throw error;
    }
  };
  server.get("/api/presenter/kit", async (request) => {
    presenterGate(request);
    const saved = await presenter.partner();
    // A saved partner whose key no longer works (rotated, or the books were emptied) helps nobody.
    const partner = saved && (await partners.authenticate(saved.apiKey)) ? saved : null;
    return { logins: auth.list(), partner };
  });
  server.post("/api/presenter/login", async (request) => {
    presenterGate(request);
    return auth.loginAs(parse(S.presenterLoginBody, request.body).username);
  });
  server.post("/api/presenter/partner", async (request) => {
    presenterGate(request);
    await presenter.savePartner(parse(S.presenterPartnerBody, request.body) as PresenterPartner);
    return { ok: true as const };
  });

  /* ───────────── Console state and live events ───────────── */

  server.get("/api/state", async (request) => {
    await auth.requireReader(request);
    return buildState();
  });

  /* Live events: unnamed SSE messages, `id` = seq for persisted events, none for chain.block. */
  server.get("/api/events/stream", async (request, reply) => {
    await auth.requireReader(request, true);
    await openStream(request, reply, {
      bus,
      warn,
      replay: (since) => bus.replay(since),
      filter: () => true,
    });
  });

  /* ───────────── Guided-demo stories: no login, power over their own partners only (story.ts) ───────────── */

  server.get("/api/story/state", async (request) => buildStoryState(await stories.find(Stories.keyOf(request))));

  server.get("/api/story/stream", async (request, reply) => {
    const story = await stories.find(Stories.keyOf(request, true));
    const following = stories.follow(story);
    request.raw.on("close", following.stop);
    await openStream(request, reply, {
      bus,
      warn,
      replay: (since) => bus.forStory(since, [...following.ids]),
      filter: (event, _persisted, meta) => storySees(event, meta, following.ids),
    });
  });

  /* ───────────── Showroom ───────────── */

  // Onboarding from the guided demo: with a story key the partner joins that story; without one (or
  // with one this issuer does not know) a new story opens, and its key comes back once, as storyKey.
  server.post("/api/customers", async (request, reply) => {
    limiter.hit(`public:${request.ip}`, config.rateLimits.publicWritesPerIpPerMinute, "from this address");
    const body = parse(S.createCustomerBody, request.body) as CreateCustomerBody;
    let story = await stories.find(Stories.keyOf(request));
    let storyKey: string | undefined;
    if (!story) {
      limiter.hit(`story:${request.ip}`, config.rateLimits.storiesPerIpPerMinute, "to start a guided demo from this address");
      const opened = await stories.open();
      story = { id: opened.id, customerIds: [] };
      storyKey = opened.key;
    }
    const storyId = story.id;
    const customer = await customers.create(body, { storyId, onCreated: (id) => stories.joined(storyId, id) });
    return reply.status(201).send({ customer, ...(storyKey ? { storyKey } : {}) });
  });

  // The showroom's own redemption: authorised by the wallet's permit signature, as before.
  server.post("/api/redemptions", async (request, reply) => {
    limiter.hit(`public:${request.ip}`, config.rateLimits.publicWritesPerIpPerMinute, "from this address");
    const body = parse(S.createRedemptionBody, request.body) as CreateRedemptionBody;
    const redemption = await redemptions.create(body);
    return reply.status(201).send({ redemption });
  });

  server.get("/api/sanctions/sample-listed-wallet", async () => sanctions.sampleListedWallet());

  // The sanctions list itself, to look through: public data, so no sign-in. Searching is a scan of
  // memory, but it is still limited per address like every other public read that does work.
  server.get<{ Querystring: { q?: string; crypto?: string; offset?: string; limit?: string } }>("/api/sanctions/list", async (request) => {
    limiter.hit(`sanctions-list:${request.ip}`, 120, "to search the sanctions list from this address");
    const { q = "", crypto, offset, limit } = request.query;
    return sanctions.browse({
      q: String(q).slice(0, 120),
      cryptoOnly: crypto === "1" || crypto === "true",
      offset: Number.parseInt(offset ?? "0", 10) || 0,
      limit: Number.parseInt(limit ?? "40", 10) || 40,
    });
  });

  /* ───────────── Approvals (officers) ───────────── */

  server.get("/api/approvals", async (request) => {
    await auth.requireReader(request);
    const [mintList, redemptionList] = await Promise.all([mints.awaitingApproval(), redemptions.awaitingApproval()]);
    return { mints: mintList, redemptions: redemptionList };
  });

  /**
   * Who approves: a guided-demo story, for its own partner's request, as the officer it names (when the
   * request carries a story key); otherwise an officer's login, as always.
   */
  const approverFor = async (request: FastifyRequest, customerOf: () => Promise<string>, approverId: string | undefined) => {
    if (!Stories.keyOf(request)) return auth.requireApprover(request, approverId);
    const story = await stories.requireOwner(request, await customerOf());
    return Stories.approver(story, approverId, config.policy.approvers.map((a) => a.id));
  };

  server.post<{ Params: { id: string } }>("/api/mint-requests/:id/approve", async (request) => {
    const body = parse(S.approveBody, request.body);
    const identity = await approverFor(request, async () => (await mints.get(request.params.id)).customerId, body.approverId);
    return { mintRequest: await mints.approve(request.params.id, identity) };
  });

  server.post<{ Params: { id: string } }>("/api/mint-requests/:id/reject", async (request) => {
    const body = parse(S.rejectBody, request.body);
    const identity = await auth.requireApprover(request, body.approverId);
    return { mintRequest: await mints.reject(request.params.id, identity, body.reason) };
  });

  server.post<{ Params: { id: string } }>("/api/redemptions/:id/approve", async (request) => {
    const body = parse(S.approveBody, request.body);
    const identity = await approverFor(request, async () => (await redemptions.get(request.params.id)).customerId, body.approverId);
    return { redemption: await redemptions.approve(request.params.id, identity) };
  });

  server.post<{ Params: { id: string } }>("/api/redemptions/:id/reject", async (request) => {
    const body = parse(S.rejectBody, request.body);
    const identity = await auth.requireApprover(request, body.approverId);
    return { redemption: await redemptions.reject(request.params.id, identity, body.reason) };
  });

  /* ───────────── Admin: partners, controls, guards ───────────── */

  server.post("/api/partners", async (request, reply) => {
    await auth.requireAdmin(request);
    const body = parse(S.createPartnerBody, request.body) as CreatePartnerBody;
    return reply.status(201).send(await partners.create(body));
  });

  server.get("/api/partners", async (request) => {
    await auth.requireAdmin(request);
    return { partners: await partners.list() };
  });

  server.post<{ Params: { id: string } }>("/api/partners/:id/archive", async (request) => {
    await auth.requireAdmin(request);
    return { partner: await partners.archive(request.params.id) };
  });

  server.post<{ Params: { id: string } }>("/api/partners/:id/restore", async (request) => {
    await auth.requireAdmin(request);
    return { partner: await partners.restore(request.params.id) };
  });

  server.post<{ Params: { id: string } }>("/api/partners/:id/api-keys", async (request, reply) => {
    await auth.requireAdmin(request);
    return reply.status(201).send(await partners.rotateKey(request.params.id));
  });

  /** Freezing: an admin, or a guided-demo story for a wallet of its own partners (and no other). */
  const mayFreeze = async (request: FastifyRequest, address: string) => {
    if (!Stories.keyOf(request)) return void (await auth.requireAdmin(request));
    const story = await stories.find(Stories.keyOf(request));
    if (!story) throw new HttpError(401, "invalid_story_key", "That story key is not this issuer's. Start the guided demo again.");
    for (const id of story.customerIds) {
      const customer = await customers.get(id);
      if (customer.wallets.some((w) => w.address.toLowerCase() === address.toLowerCase())) return;
    }
    throw new HttpError(403, "not_your_story", "A guided-demo story freezes only the wallets of the partners it onboarded.");
  };
  server.post("/api/controls/freeze", async (request) => {
    const { address } = parse(S.addressBody, request.body);
    await mayFreeze(request, address);
    return controls.freeze(address);
  });
  server.post("/api/controls/unfreeze", async (request) => {
    const { address } = parse(S.addressBody, request.body);
    await mayFreeze(request, address);
    return controls.unfreeze(address);
  });
  server.post("/api/controls/pause", async (request) => {
    await auth.requireAdmin(request);
    return controls.pause();
  });
  server.post("/api/controls/unpause", async (request) => {
    await auth.requireAdmin(request);
    return controls.unpause();
  });
  server.post("/api/controls/minter-allowance", async (request) => {
    await auth.requireAdmin(request);
    return controls.setMinterAllowance(parse(S.allowanceBody, request.body).allowanceCents);
  });
  // The contract refuses this mint by design: an admin may try it, and so may a guided-demo story, a few times a minute.
  server.post("/api/guards/unbacked-mint", async (request) => {
    if (Stories.keyOf(request)) {
      const story = await stories.find(Stories.keyOf(request));
      if (!story) throw new HttpError(401, "invalid_story_key", "That story key is not this issuer's. Start the guided demo again.");
      limiter.hit(`guard:${story.id}`, config.rateLimits.storyGuardsPerMinute, "from this guided demo");
    } else {
      await auth.requireAdmin(request);
    }
    return controls.unbackedMint(parse(S.guardBody, request.body).amountCents);
  });

  /* ───────────── Bank webhook ───────────── */

  /* Signature over `${timestamp}.${rawBody}`, stale timestamps refused, duplicates ignored. */
  server.post("/webhooks/bank", async (request) => {
    const rawBody = (request as FastifyRequest & { rawBody?: string }).rawBody;
    const timestamp = header(request, "x-bank-timestamp");
    const signature = (header(request, "x-bank-signature") ?? "").replace(/^sha256=/, "");
    if (!rawBody || !timestamp || !signature) {
      throw new HttpError(401, "invalid_signature", "Missing webhook signature headers.");
    }
    const expected = crypto.createHmac("sha256", config.bank.webhookSecret).update(`${timestamp}.${rawBody}`).digest();
    const provided = /^[0-9a-f]{64}$/i.test(signature) ? Buffer.from(signature, "hex") : Buffer.alloc(0);
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      throw new HttpError(401, "invalid_signature", "The webhook signature does not match.");
    }
    // The timestamp is part of what was signed, so an old capture cannot be replayed later.
    const sentAt = Number(timestamp);
    if (!Number.isInteger(sentAt) || Math.abs(Math.floor(Date.now() / 1000) - sentAt) > config.bank.webhookToleranceSeconds) {
      throw new HttpError(401, "stale_webhook", "The webhook timestamp is outside the accepted window.");
    }

    const event = parse(S.webhookEvent, request.body) as BankWebhookEvent;
    if (event.type !== "account.credited" || event.data.accountId !== trustAccountId) {
      return { received: true, ignored: true };
    }
    const result = await mints.handleDeposit(event);
    return { received: true, duplicate: result.duplicate, mintRequestId: result.mintRequestId };
  });

  /* ───────────── Partner API ───────────── */

  const openapi = openApiDocument(config);
  const docs = docsHtml(config, openapi);
  registerV1(server, {
    app,
    partners,
    customers,
    mints,
    redemptions,
    webhooks,
    apiLog,
    flows,
    limiter,
    publicConfig,
    openapi: () => openapi,
    docsHtml: () => docs,
  });

  await server.listen({ port: config.port, host: config.host });
  log(`issuer listening on http://${config.host === "0.0.0.0" ? "0.0.0.0" : "localhost"}:${config.port} (public ${config.publicIssuerUrl})`);
  log(
    `mode: ${config.hosted ? "hosted" : "local"}; presenter mode ${config.presenterMode ? "ON (x-approver-token / x-admin-token accepted, console readable without login)" : "off"}; presenter kit ${presenter.enabled ? "ON (PRESENTER_CODE signs in as any staff user)" : "off"}; ${auth.count} staff login(s); partner webhooks to private addresses ${config.partnerWebhooks.allowPrivate ? "allowed" : "refused"}`,
  );

  watcher.start();
  webhooks.start();
  const stopGasMetric = startGasMetric(chain, config.gasMetricIntervalMs, warn);
  void sanctions.start().then(() => {
    if (!sanctions.loaded) warn("sanctions list NOT loaded: onboarding and minting are refused until it is (fail closed)");
  });

  /* Resume anything left in an intermediate state, expire stale intents, now and periodically. */
  const sweep = async () => {
    try {
      await customers.sweep();
      await mints.sweep();
      await redemptions.sweep();
      await attestor.watchdog();
    } catch (error) {
      warn(`sweep failed: ${errorMessage(error)}`);
    }
  };
  void sweep();
  const sweepTimer = setInterval(() => void sweep(), config.sweepMs);

  const shutdown = async () => {
    clearInterval(sweepTimer);
    stopGasMetric();
    watcher.stop();
    webhooks.stop();
    sanctions.stop();
    await server.close().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  log(
    `policy: by rule up to ${formatSgd(config.policy.autoApproveMaxCents)}, one officer up to ${formatSgd(config.policy.dualApprovalThresholdCents)}, two above; mint limits ${formatSgd(config.policy.minMintCents)} to ${formatSgd(config.policy.maxMintCents)}; redemptions above ${formatSgd(config.policy.redemptionApprovalThresholdCents)} need the ${config.policy.redemptionApproverId} officer; mint intents expire after ${config.policy.mintIntentTtlSeconds}s`,
  );
}

main().catch((error) => {
  console.error(`Issuer failed to start: ${errorMessage(error)}`);
  process.exit(1);
});
