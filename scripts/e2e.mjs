#!/usr/bin/env node
/**
 * End-to-end verification against the running stack ("npm run demo" or "npm run demo:testnet" in another
 * terminal).
 *
 * Everything goes through the public HTTP APIs of the issuer and the sandbox bank, the live
 * event streams, a webhook receiver started here, and direct reads of the chain. Nothing is stubbed
 * and nothing reaches into a database. Exits non-zero if any check fails.
 *
 * Sections 0-11 are the showroom checks. Sections 12 onwards exercise the partner API.
 * In presenter mode (npm run demo) the showroom sections use the presenter tokens, as the showroom
 * does; otherwise (npm run demo:testnet) they use staff logins. On the test chain run it on a fresh
 * contract (npm run deploy:testnet, then start again): it expects empty books, and leaves its test
 * partners behind.
 * The mint-intent expiry checks need a short TTL: start the stack with MINT_INTENT_TTL_SECONDS=30.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// viem is installed for the issuer service; the root package deliberately has no dependencies of its own.
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
const { createPublicClient, http: viemHttp, parseAbi } = require("viem");
const { generatePrivateKey, privateKeyToAccount } = require("viem/accounts");

const TOKEN_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function nonces(address) view returns (uint256)",
  "function isFrozen(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function attestedReserves() view returns (uint256)",
  "function minterAllowance(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);
const UNITS_PER_CENT = 10_000n;
const units = (cents) => BigInt(cents) * UNITS_PER_CENT;
const sgd = (cents) => `S$${(BigInt(cents) / 100n).toLocaleString("en-US")}.${String(BigInt(cents) % 100n).padStart(2, "0")}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ───────────── Reporting ───────────── */

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
    throw new Error(`check failed: ${name}`);
  }
}
function skip(name, why) {
  skipped++;
  console.log(`  skip  ${name}\n        ${why}`);
}
function section(title) {
  console.log(`\n${title}`);
}

/* ───────────── HTTP ───────────── */

// DEMO_ENV_FILE points at another stack's settings (same shape as .demo-env.json), e.g. the hosting kit.
const demoEnvPath = path.resolve(process.env.DEMO_ENV_FILE ?? path.join(root, ".demo-env.json"));
if (!fs.existsSync(demoEnvPath)) {
  console.error('No .demo-env.json found. Start the stack first with "npm run demo".');
  process.exit(2);
}
const demoEnv = JSON.parse(fs.readFileSync(demoEnvPath, "utf8"));
const ISSUER = process.env.ISSUER_URL ?? demoEnv.issuerUrl;
const BANK = process.env.BANK_URL ?? demoEnv.bankUrl;
const PRESENTER = demoEnv.presenterMode === true;
const TOKENS = demoEnv.approverTokens ?? {};
const STAFF = Object.fromEntries((demoEnv.staffUsers ?? []).map((u) => [u.username, u]));

async function call(base, method, pathname, { body, headers } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // leave json null; the caller will see the status
  }
  return { status: response.status, json, text, headers: response.headers };
}
async function ok(base, method, pathname, options) {
  const result = await call(base, method, pathname, options);
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`${method} ${pathname} -> HTTP ${result.status}: ${result.text}`);
  }
  return result.json;
}
const issuer = (method, pathname, options) => ok(ISSUER, method, pathname, options);
const bank = (method, pathname, options) => ok(BANK, method, pathname, options);

/* Staff sessions, logged in once. */
const sessions = {};
const bearer = (username) => ({ authorization: `Bearer ${sessions[username]}` });
/** Who reads the console and uses the controls: the presenter token in presenter mode, else the admin login. */
const readHeaders = () => (PRESENTER ? { "x-admin-token": demoEnv.adminToken } : bearer("admin"));
const adminHeaders = () => (PRESENTER ? { "x-admin-token": demoEnv.adminToken } : bearer("admin"));
const getState = () => issuer("GET", "/api/state", { headers: readHeaders() });
const streamAuth = () => (PRESENTER ? "" : `&access_token=${encodeURIComponent(sessions.admin)}`);

/* ───────────── Live events (a small SSE client over fetch) ───────────── */

const events = [];
const waiters = new Set();
let sawNamedEvent = false;
let blocksWithId = 0;

function openStream(url, onEvent, headers = {}) {
  const controller = new AbortController();
  const state = { status: null };
  const done = (async () => {
    const response = await fetch(url, { headers: { accept: "text/event-stream", ...headers }, signal: controller.signal });
    state.status = response.status;
    if (!response.ok) throw new Error(`event stream ${url} -> HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let id = null;
        const data = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          else if (line.startsWith("event:")) sawNamedEvent = true;
        }
        if (data.length) onEvent(JSON.parse(data.join("\n")), id);
      }
    }
  })().catch((error) => {
    // A refused stream (401/404) is what some checks expect; only unexpected failures are printed.
    if (error.name !== "AbortError" && !(state.status >= 400)) console.error(`event stream error: ${error.message}`);
  });
  return { close: () => controller.abort(), done, state };
}

function onLiveEvent(event, id) {
  if (event.type === "chain.block" && id !== null) blocksWithId++;
  events.push({ ...event, sseId: id, receivedAt: Date.now() });
  for (const waiter of [...waiters]) waiter();
}

/** Resolves with the first received event of `type` that satisfies `predicate`. */
function waitForEvent(type, predicate = () => true, timeoutMs = 60_000, list = events) {
  return new Promise((resolve, reject) => {
    const find = () => list.find((e) => e.type === type && predicate(e.data, e));
    const found = find();
    if (found) return resolve(found);
    const waiter = () => {
      const hit = find();
      if (hit) {
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(hit);
      }
    };
    const timer = setTimeout(() => {
      waiters.delete(waiter);
      reject(new Error(`timed out after ${timeoutMs / 1000}s waiting for event ${type}`));
    }, timeoutMs);
    waiters.add(waiter);
  });
}

async function until(description, fn, timeoutMs = 60_000, everyMs = 250) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${description}`);
    await sleep(everyMs);
  }
}

/* ───────────── Webhook receiver (a partner's endpoint) ───────────── */

const received = [];
let refuseFirst = true;
function startReceiver() {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        // The very first delivery is refused, so the retry with backoff is exercised for real.
        if (refuseFirst) {
          refuseFirst = false;
          received.push({ refused: true, headers: request.headers, raw, at: Date.now() });
          response.writeHead(503).end("busy, try again");
          return;
        }
        received.push({ refused: false, headers: request.headers, raw, json: JSON.parse(raw), at: Date.now() });
        for (const waiter of [...waiters]) waiter();
        response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
    });
    // E2E_WEBHOOK_HOST: how the issuer reaches this receiver (host.docker.internal when it runs in a container).
    server.listen(0, process.env.E2E_WEBHOOK_HOST ? "0.0.0.0" : "127.0.0.1", () => resolve(server));
  });
}

function signatureValid(delivery, secret) {
  const timestamp = delivery.headers["x-vanda-timestamp"];
  const header = String(delivery.headers["x-vanda-signature"] ?? "");
  if (!timestamp || !header.startsWith("v1=")) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${delivery.raw}`).digest();
  const given = Buffer.from(header.slice(3), "hex");
  const fresh = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) < 300;
  return fresh && given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function waitForWebhook(type, predicate = () => true, timeoutMs = 60_000) {
  return until(`webhook ${type}`, () => received.find((d) => !d.refused && d.json.type === type && predicate(d.json)), timeoutMs, 100);
}

/* ───────────── Scenario ───────────── */

async function main() {
  const startedAt = Date.now();
  for (const username of Object.keys(STAFF)) {
    const login = await issuer("POST", "/api/auth/login", { body: { username, password: STAFF[username].password } });
    sessions[username] = login.token;
  }
  const state0 = await getState();
  const { config } = state0;
  const tokenAddress = config.token.address;
  const chain = createPublicClient({ transport: viemHttp(config.chain.rpcUrl) });
  const read = (functionName, args = []) => chain.readContract({ address: tokenAddress, abi: TOKEN_ABI, functionName, args });

  // When each block number was first seen here, to check that steps wait for their confirmations.
  // A block counts as seen at the first poll that reports it or any later block.
  const blockSeenAt = new Map();
  let lastSeenBlock = Number(await chain.getBlockNumber({ cacheTime: 0 }));
  const BLOCK_POLL_MS = 40;
  const blockPoller = setInterval(() => {
    chain.getBlockNumber({ cacheTime: 0 }).then((n) => {
      for (let k = lastSeenBlock + 1; k <= Number(n); k++) if (!blockSeenAt.has(k)) blockSeenAt.set(k, Date.now());
      lastSeenBlock = Math.max(lastSeenBlock, Number(n));
    }, () => {});
  }, BLOCK_POLL_MS);

  section("0. Stack");
  check("issuer state is served", state0.config.token.symbol.length > 0 && state0.lastSeq >= 0);
  check("chain RPC from config answers with the configured chain id", (await chain.getChainId()) === config.chain.id);
  check("sanctions list is loaded with real data", config.sanctions.loaded && config.sanctions.entryCount > 1000 && config.sanctions.cryptoAddressCount > 0,
    JSON.stringify(config.sanctions));
  check("notices cover bank, chain, identity and keys", ["bank", "chain", "identity", "keys"].every((a) => config.notices.some((n) => n.area === a)));
  check("policy defaults", config.policy.dualApprovalThresholdCents === 1_000_000 && config.policy.minMintCents === 1_000 && config.policy.maxMintCents === 100_000_000);
  check("approver tokens available for both approvers", config.policy.approvers.every((a) => (PRESENTER ? typeof TOKENS[a.id] === "string" : Object.values(STAFF).some((u) => u.roles.includes(a.id)))));
  check("six different role addresses", new Set(Object.values(config.roles).map((a) => a.toLowerCase())).size === 6);

  const stream = openStream(`${ISSUER}/api/events/stream?since=${state0.lastSeq}${streamAuth()}`, onLiveEvent);
  const supply0 = await read("totalSupply");
  const run = Math.random().toString(36).slice(2, 8).toUpperCase();

  /* 1 */
  section("1. Customer opens and funds a bank account");
  const opened = await bank("POST", "/accounts", { body: { ownerName: `Harbourfront Provisions ${run} Pte Ltd` } });
  const account = opened.account;
  const secretHeader = { "x-account-secret": opened.accountSecret };
  check("account opened with a secret", account.id && opened.accountSecret && account.balanceCents === 0);
  const funded = await bank("POST", `/accounts/${account.id}/sandbox-fund`, { body: { amountCents: 10_000_000 }, headers: secretHeader });
  check("sandbox funding of S$100,000 arrived", funded.account.balanceCents === 10_000_000 && funded.txn.fromAccountId === "external-world");
  const denied = await call(BANK, "GET", `/accounts/${account.id}`, { headers: { "x-account-secret": "wrong" } });
  check("account cannot be read without its secret", denied.status === 401);
  const overdraft = await call(BANK, "POST", "/transfers", {
    headers: secretHeader,
    body: { fromAccountId: account.id, toAccountId: config.bank.trustAccountId, amountCents: 10_000_001, reference: "too much" },
  });
  check("no overdraft", overdraft.status === 422 && overdraft.json.error === "insufficient_funds", overdraft.text);

  /* 2 */
  section("2. Onboarding with a freshly generated wallet");
  const wallet = privateKeyToAccount(generatePrivateKey());
  const legalName = `Harbourfront Provisions ${run} Pte Ltd`;
  const created = await issuer("POST", "/api/customers", {
    body: { legalName, country: "SG", walletAddress: wallet.address, bankAccountId: account.id },
  });
  // The rest of the showroom's partners join this story, as a browser keeps its key: one story per run, not one per partner.
  const showroomStory = { "x-story-key": created.storyKey };
  const customerId = created.customer.id;
  check("customer stored as screening", created.customer.status === "screening" && created.customer.virtualAccountNumber === null);
  await waitForEvent("customer.created", (d) => d.customer.id === customerId);
  const screening = await waitForEvent("screening.completed", (d) => d.customerId === customerId);
  check("screened against the real list and clear", screening.data.result.outcome === "clear" && screening.data.result.listEntryCount === config.sanctions.entryCount && screening.data.result.walletHit === false,
    JSON.stringify(screening.data.result));
  const activated = await waitForEvent("customer.activated", (d) => d.customer.id === customerId);
  const virtualAccountNumber = activated.data.customer.virtualAccountNumber;
  check("customer activated with a virtual account at the bank", activated.data.customer.status === "active" && /^\d+$/.test(virtualAccountNumber));
  const unknownBank = await call(ISSUER, "POST", "/api/customers", {
    headers: showroomStory,
    body: { legalName: `Nobody ${run}`, country: "SG", walletAddress: privateKeyToAccount(generatePrivateKey()).address, bankAccountId: "acc_does_not_exist" },
  });
  check("onboarding with an unknown bank account is refused", unknownBank.status === 422 && unknownBank.json.error === "unknown_bank_account", unknownBank.text);

  /* 3 */
  section("3. Wire to the virtual account, dual approval, mint");
  const BIG = 2_500_000; // S$25,000: above the S$10,000 dual-approval threshold
  const wire1 = await bank("POST", "/transfers", {
    headers: secretHeader,
    body: { fromAccountId: account.id, toVirtualAccountNumber: virtualAccountNumber, amountCents: BIG, reference: "VSGD purchase" },
  });
  check("bank transfer routed through the virtual account to the trust account", wire1.txn.toAccountId === config.bank.trustAccountId && wire1.txn.virtualAccountNumber === virtualAccountNumber);
  const deposit = await waitForEvent("bank.deposit.received", (d) => d.bankTxnId === wire1.txn.id);
  const mint1 = deposit.data.mintRequestId;
  check("signed webhook received and matched to the customer", deposit.data.customerId === customerId && deposit.data.amountCents === BIG && deposit.flowId === mint1);
  const depositLedger = await waitForEvent("ledger.posted", (d, e) => e.flowId === mint1);
  const debits = depositLedger.data.entry.lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = depositLedger.data.entry.lines.reduce((sum, l) => sum + l.creditCents, 0);
  check("deposit posted to the ledger, debits equal credits", debits === BIG && credits === BIG);
  const checks = await waitForEvent("mint.checks.completed", (d) => d.mintRequestId === mint1);
  check("all four automatic checks passed", checks.data.passed === true && checks.data.checks.length === 4 && checks.data.checks.every((c) => c.ok), JSON.stringify(checks.data.checks));
  const awaiting = await waitForEvent("mint.awaiting_approval", (d) => d.mintRequest.id === mint1);
  check("two approvals required above the threshold", awaiting.data.mintRequest.requiredApprovals === 2 && awaiting.data.mintRequest.status === "awaiting_approval");
  const midState = await getState();
  check("pending mint is balanced: bank = supply + pending mint", midState.recon.status === "balanced" && midState.recon.pendingMintCents === BIG, JSON.stringify(midState.recon));

  // Presenter mode: the per-approver token, as the showroom sends it. Otherwise: the officer's own login.
  const approve = (id, approverId, token) =>
    PRESENTER
      ? call(ISSUER, "POST", `/api/mint-requests/${id}/approve`, { body: { approverId }, headers: { "x-approver-token": token ?? TOKENS[approverId] } })
      : call(ISSUER, "POST", `/api/mint-requests/${id}/approve`, { body: {}, headers: token ? { authorization: `Bearer ${token}` } : bearer(approverId) });

  const wrongToken = await approve(mint1, "treasury", PRESENTER ? "not-the-token" : "vss_not-a-session");
  check("approval with a wrong token is refused", wrongToken.status === 401 && wrongToken.json.error === (PRESENTER ? "invalid_approver_token" : "unauthorized"), wrongToken.text);
  // Presenter: the compliance token cannot act as treasury. Logins: the admin, who holds no officer role, cannot approve.
  const swappedToken = PRESENTER ? await approve(mint1, "treasury", TOKENS.compliance) : await approve(mint1, "treasury", sessions.admin);
  check("one approver's token does not work for the other", PRESENTER ? swappedToken.status === 401 : swappedToken.status === 403, swappedToken.text);
  const first = await approve(mint1, "treasury");
  check("first approval recorded, still awaiting the second", first.status === 200 && first.json.mintRequest.approvals.length === 1 && first.json.mintRequest.status === "awaiting_approval", first.text);
  const again = await approve(mint1, "treasury");
  check("the same approver cannot approve twice", again.status === 409 && again.json.error === "approver_already_approved", again.text);
  check("nothing was minted on one approval", (await read("balanceOf", [wallet.address])) === 0n);
  const second = await approve(mint1, "compliance");
  check("second, different approver approves", second.status === 200 && second.json.mintRequest.approvals.length === 2 && second.json.mintRequest.status === "approved", second.text);

  const attestation = await waitForEvent("attestation.confirmed", (d) => d.mintRequestId === mint1);
  check("reserve attestation mined with the bank's balance", attestation.data.attestedReservesCents === attestation.data.bankBalanceCents && attestation.data.blockNumber > 0);
  const submitted = await waitForEvent("mint.tx.submitted", (d) => d.mintRequestId === mint1);
  const confirmed = await waitForEvent("mint.tx.confirmed", (d) => d.mintRequestId === mint1);
  check("mint transaction submitted by the minter key, then confirmed", submitted.data.txHash === confirmed.data.txHash && submitted.data.minter.toLowerCase() === config.roles.minter.toLowerCase() && submitted.seq < confirmed.seq);
  const completed1 = await waitForEvent("mint.completed", (d) => d.mintRequest.id === mint1);
  const mintReceipt = await chain.getTransactionReceipt({ hash: confirmed.data.txHash });
  check("mint transaction is in a real block and succeeded", mintReceipt.status === "success" && Number(mintReceipt.blockNumber) === confirmed.data.blockNumber && completed1.data.mintRequest.mintBlockNumber === confirmed.data.blockNumber);
  const attestReceipt = await chain.getTransactionReceipt({ hash: attestation.data.txHash });
  check("attestation was sent by the attestor key, mint by the minter key", attestReceipt.from.toLowerCase() === config.roles.attestor.toLowerCase() && mintReceipt.from.toLowerCase() === config.roles.minter.toLowerCase());
  check("on-chain balanceOf equals the amount wired", (await read("balanceOf", [wallet.address])) === units(BIG), String(await read("balanceOf", [wallet.address])));
  check("on-chain totalSupply grew by the amount", (await read("totalSupply")) === supply0 + units(BIG));
  const recon1 = await waitForEvent("recon.completed", (d, e) => e.flowId === mint1);
  check("reconciliation event: balanced", recon1.data.recon.status === "balanced", recon1.data.recon.note);
  const state1 = await getState();
  check("reconciliation in state: balanced, bank = supply + pending", state1.recon.status === "balanced" && state1.recon.bankReserveCents === state1.recon.onchainSupplyCents + state1.recon.pendingMintCents + state1.recon.pendingPayoutCents && state1.recon.pendingMintCents === 0,
    JSON.stringify(state1.recon));
  check("ledger tokens outstanding equals on-chain supply", state1.recon.ledgerLiabilityCents === state1.recon.onchainSupplyCents && state1.token.totalSupplyCents === Number((await read("totalSupply")) / UNITS_PER_CENT));
  const holder = state1.holders.find((h) => h.address.toLowerCase() === wallet.address.toLowerCase());
  check("holder list (from Transfer logs) shows the wallet", holder && holder.balanceCents === BIG && holder.customerId === customerId && holder.frozen === false, JSON.stringify(state1.holders));
  const order = ["bank.deposit.received", "mint.checks.completed", "mint.awaiting_approval", "attestation.confirmed", "mint.tx.submitted", "mint.tx.confirmed", "mint.completed"]
    .map((t) => events.find((e) => e.type === t && e.flowId === mint1).seq);
  check("events arrived in the order the steps really happened", order.every((seq, i) => i === 0 || seq > order[i - 1]), order.join(","));

  /* 4 */
  section("4. Amount below the dual threshold: one approver is enough");
  // S$5,000: above the S$1,000 policy auto-approval, at or below the S$10,000 dual threshold.
  const SMALL = 500_000;
  const wire2 = await bank("POST", "/transfers", {
    headers: secretHeader,
    body: { fromAccountId: account.id, toVirtualAccountNumber: virtualAccountNumber, amountCents: SMALL, reference: "VSGD top-up" },
  });
  const deposit2 = await waitForEvent("bank.deposit.received", (d) => d.bankTxnId === wire2.txn.id);
  const mint2 = deposit2.data.mintRequestId;
  const awaiting2 = await waitForEvent("mint.awaiting_approval", (d) => d.mintRequest.id === mint2);
  check("one approval required at or below the threshold", awaiting2.data.mintRequest.requiredApprovals === 1);
  const single = await approve(mint2, "compliance");
  check("single approval approves the request", single.status === 200 && single.json.mintRequest.status === "approved", single.text);
  await waitForEvent("mint.completed", (d) => d.mintRequest.id === mint2);
  check("on-chain balance is now both mints", (await read("balanceOf", [wallet.address])) === units(BIG + SMALL));
  const late = await approve(mint2, "treasury");
  check("a completed request cannot be approved again", late.status === 409 && late.json.error === "invalid_state", late.text);

  /* 5 */
  section("5. Rejection refunds the deposit");
  const REFUND = 200_000; // S$2,000: above the policy threshold, so an officer decides
  const beforeReject = (await bank("GET", `/accounts/${account.id}`, { headers: secretHeader })).account.balanceCents;
  const wire3 = await bank("POST", "/transfers", {
    headers: secretHeader,
    body: { fromAccountId: account.id, toVirtualAccountNumber: virtualAccountNumber, amountCents: REFUND, reference: "to be rejected" },
  });
  const deposit3 = await waitForEvent("bank.deposit.received", (d) => d.bankTxnId === wire3.txn.id);
  const mint3 = deposit3.data.mintRequestId;
  await waitForEvent("mint.awaiting_approval", (d) => d.mintRequest.id === mint3);
  const rejected = await call(ISSUER, "POST", `/api/mint-requests/${mint3}/reject`, PRESENTER
    ? { body: { approverId: "treasury", reason: "Source of funds not documented" }, headers: { "x-approver-token": TOKENS.treasury } }
    : { body: { reason: "Source of funds not documented" }, headers: bearer("treasury") });
  check("rejection accepted", rejected.status === 200 && rejected.json.mintRequest.status === "rejected", rejected.text);
  const rejectedEvent = await waitForEvent("mint.rejected", (d) => d.mintRequest.id === mint3);
  check("refund paid through the bank API", typeof rejectedEvent.data.refundBankTxnId === "string" && rejectedEvent.data.refundBankTxnId.length > 0);
  const afterReject = (await bank("GET", `/accounts/${account.id}`, { headers: secretHeader })).account.balanceCents;
  check("the customer's bank balance is back where it was", afterReject === beforeReject, `${beforeReject} -> ${afterReject}`);
  const stateAfterReject = await getState();
  check("books still balanced after the refund", stateAfterReject.recon.status === "balanced" && stateAfterReject.recon.pendingMintCents === 0, JSON.stringify(stateAfterReject.recon));

  /* 6 */
  section("6. Unbacked mint is refused by the contract");
  const supplyBeforeGuard = await read("totalSupply");
  const guard = await issuer("POST", "/api/guards/unbacked-mint", { body: { amountCents: 100_000_000 }, headers: adminHeaders() });
  check("decoded revert reason is ReservesExceeded", guard.revertReason.includes("ReservesExceeded"), guard.revertReason);
  check("the reverted transaction was broadcast and mined", /^0x[0-9a-f]{64}$/.test(guard.txHash) && guard.blockNumber > 0);
  const guardReceipt = await chain.getTransactionReceipt({ hash: guard.txHash });
  check("its on-chain receipt says reverted, in the reported block", guardReceipt.status === "reverted" && Number(guardReceipt.blockNumber) === guard.blockNumber);
  check("supply did not move", (await read("totalSupply")) === supplyBeforeGuard);
  await waitForEvent("guard.unbacked_mint.rejected", (d) => d.txHash === guard.txHash);
  const tooSmall = await call(ISSUER, "POST", "/api/guards/unbacked-mint", { body: { amountCents: 0 }, headers: adminHeaders() });
  check("invalid guard input is refused", tooSmall.status === 400);

  /* 7 */
  section("7. A wallet on the OFAC list is blocked");
  const listed = await issuer("GET", "/api/sanctions/sample-listed-wallet");
  check("sample listed wallet comes from the loaded list", /^0x[0-9a-fA-F]{40}$/.test(listed.address) && listed.listedName.length > 0, JSON.stringify(listed));
  const browse = await issuer("GET", "/api/sanctions/list?limit=5");
  const found = await issuer("GET", `/api/sanctions/list?q=${listed.address.toUpperCase()}`);
  const cryptoOnly = await issuer("GET", "/api/sanctions/list?crypto=1&limit=3");
  check("the list can be looked through, with no sign-in: all of it, A to Z", browse.total === browse.list.entryCount && browse.entries.length === 5 &&
    browse.entries.every((e, i, a) => i === 0 || a[i - 1].name.localeCompare(e.name, "en") <= 0), `${browse.total} ${browse.list.entryCount}`);
  check("searching by wallet address finds the listed entry", found.total >= 1 && found.entries.some((e) => e.name === listed.listedName && e.wallets.some((w) => w.address.toLowerCase() === listed.address)),
    JSON.stringify(found.entries.slice(0, 2)));
  check("'only those with crypto addresses' narrows the list", cryptoOnly.total === cryptoOnly.withCrypto && cryptoOnly.total > 0 && cryptoOnly.total < browse.total && cryptoOnly.entries.every((e) => e.wallets.length > 0));
  const account2 = (await bank("POST", "/accounts", { body: { ownerName: `Quayside Imports ${run} Pte Ltd` } })).account;
  const blockedCreate = await issuer("POST", "/api/customers", {
    headers: showroomStory,
    body: { legalName: `Quayside Imports ${run} Pte Ltd`, country: "SG", walletAddress: listed.address, bankAccountId: account2.id },
  });
  const blockedId = blockedCreate.customer.id;
  const screening2 = await waitForEvent("screening.completed", (d) => d.customerId === blockedId);
  check("wallet hit with the listed name", screening2.data.result.walletHit === true && screening2.data.result.outcome === "hit" && screening2.data.result.walletListedName === listed.listedName,
    JSON.stringify(screening2.data.result));
  const blocked = await waitForEvent("customer.blocked", (d) => d.customer.id === blockedId);
  check("customer blocked, no virtual account issued", blocked.data.customer.status === "blocked" && blocked.data.customer.virtualAccountNumber === null);
  const namedCreate = await issuer("POST", "/api/customers", {
    headers: showroomStory,
    body: { legalName: listed.listedName, country: "SG", walletAddress: privateKeyToAccount(generatePrivateKey()).address, bankAccountId: account2.id },
  });
  const screening3 = await waitForEvent("screening.completed", (d) => d.customerId === namedCreate.customer.id);
  check("a listed name is blocked too, even with a clean wallet", screening3.data.result.outcome === "hit" && screening3.data.result.nameHits.length > 0 && screening3.data.result.nameHits[0].score >= 0.9,
    JSON.stringify(screening3.data.result.nameHits));

  /* 8 */
  section("8. Freeze, then redemption fails with the contract's revert reason");
  const signPermitFor = async (signer, amountCents, spender = config.roles.minter) => {
    const nonce = await read("nonces", [signer.address]);
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const signature = await signer.signTypedData({
      domain: { name: config.token.name, version: "1", chainId: config.chain.id, verifyingContract: tokenAddress },
      types: {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Permit",
      message: { owner: signer.address, spender, value: units(amountCents), nonce, deadline: BigInt(deadline) },
    });
    return { deadline, r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}`, v: Number.parseInt(signature.slice(130, 132), 16) };
  };
  const signPermit = (amountCents) => signPermitFor(wallet, amountCents);

  const freeze = await issuer("POST", "/api/controls/freeze", { body: { address: wallet.address }, headers: adminHeaders() });
  const frozenEvent = await waitForEvent("control.frozen", (d) => d.txHash === freeze.txHash);
  const freezeReceipt = await chain.getTransactionReceipt({ hash: freeze.txHash });
  check("freeze is a real transaction from the compliance key", freezeReceipt.status === "success" && freezeReceipt.from.toLowerCase() === config.roles.compliance.toLowerCase() && frozenEvent.data.blockNumber === Number(freezeReceipt.blockNumber));
  check("contract reports the wallet as frozen", (await read("isFrozen", [wallet.address])) === true);
  check("holder list shows it frozen", (await getState()).holders.find((h) => h.address.toLowerCase() === wallet.address.toLowerCase()).frozen === true);

  const balanceBeforeFrozenRedeem = await read("balanceOf", [wallet.address]);
  const frozenRedeem = await issuer("POST", "/api/redemptions", {
    body: { customerId, amountCents: 100_000, permit: await signPermit(100_000) },
  });
  check("redemption accepted as requested", frozenRedeem.redemption.status === "requested");
  const redeemFailed = await waitForEvent("redeem.failed", (d) => d.redemptionId === frozenRedeem.redemption.id);
  check("redeem.failed carries the contract's AccountFrozen revert", redeemFailed.data.reason.includes("AccountFrozen") && redeemFailed.data.reason.toLowerCase().includes(wallet.address.toLowerCase()), redeemFailed.data.reason);
  check("no tokens moved", (await read("balanceOf", [wallet.address])) === balanceBeforeFrozenRedeem);
  const failedInState = (await getState()).redemptions.find((r) => r.id === frozenRedeem.redemption.id);
  check("redemption is failed in state with the reason", failedInState.status === "failed" && failedInState.failureReason.includes("AccountFrozen"));

  /* 9 */
  section("9. Unfreeze, then redeem with a real signed permit");
  const unfreeze = await issuer("POST", "/api/controls/unfreeze", { body: { address: wallet.address }, headers: adminHeaders() });
  await waitForEvent("control.unfrozen", (d) => d.txHash === unfreeze.txHash);
  check("contract reports the wallet as no longer frozen", (await read("isFrozen", [wallet.address])) === false);

  const REDEEM = 1_000_000; // S$10,000: at the redemption approval threshold, so no person is involved
  const tokensBefore = await read("balanceOf", [wallet.address]);
  const supplyBefore = await read("totalSupply");
  const bankBefore = (await bank("GET", `/accounts/${account.id}`, { headers: secretHeader })).account.balanceCents;
  const trustBefore = (await getState()).bank.trustBalanceCents;

  const badPermit = await signPermit(REDEEM);
  const tampered = await issuer("POST", "/api/redemptions", {
    body: { customerId, amountCents: REDEEM + 100, permit: badPermit }, // signed for a different amount
  });
  const tamperedFailed = await waitForEvent("redeem.failed", (d) => d.redemptionId === tampered.redemption.id);
  check("a permit signed for a different amount is refused by the contract", tamperedFailed.data.reason.includes("ERC2612InvalidSigner"), tamperedFailed.data.reason);

  const redeem = await issuer("POST", "/api/redemptions", {
    body: { customerId, amountCents: REDEEM, permit: await signPermit(REDEEM) },
  });
  const redemptionId = redeem.redemption.id;
  await waitForEvent("redeem.requested", (d) => d.redemption.id === redemptionId);
  const tokensReceived = await waitForEvent("redeem.tokens.received", (d) => d.redemptionId === redemptionId);
  const burned = await waitForEvent("redeem.burn.confirmed", (d) => d.redemptionId === redemptionId);
  const paid = await waitForEvent("redeem.payout.sent", (d) => d.redemptionId === redemptionId);
  const reattested = await waitForEvent("attestation.confirmed", (d, e) => e.flowId === redemptionId);
  const reconRedeem = await waitForEvent("recon.completed", (d, e) => e.flowId === redemptionId);
  const redeemDone = await waitForEvent("redeem.completed", (d) => d.redemption.id === redemptionId);

  const collectReceipt = await chain.getTransactionReceipt({ hash: tokensReceived.data.txHash });
  const burnReceipt = await chain.getTransactionReceipt({ hash: burned.data.txHash });
  check("tokens collected with permit + transferFrom by the minter key", collectReceipt.status === "success" && collectReceipt.from.toLowerCase() === config.roles.minter.toLowerCase() && tokensReceived.data.amountCents === REDEEM);
  check("burn mined", burnReceipt.status === "success" && Number(burnReceipt.blockNumber) === burned.data.blockNumber && redeemDone.data.redemption.burnTxHash === burned.data.txHash);
  check("tokens left the customer's wallet", (await read("balanceOf", [wallet.address])) === tokensBefore - units(REDEEM));
  check("tokens were burned: supply fell by the amount", (await read("totalSupply")) === supplyBefore - units(REDEEM));
  check("the minter holds nothing afterwards", (await read("balanceOf", [config.roles.minter])) === 0n);
  const bankAfter = (await bank("GET", `/accounts/${account.id}`, { headers: secretHeader })).account.balanceCents;
  check("bank payout arrived in the customer's account", bankAfter === bankBefore + REDEEM && paid.data.toAccountId === account.id && redeemDone.data.redemption.bankTxnId === paid.data.bankTxnId, `${bankBefore} -> ${bankAfter}`);
  check("trust account fell by the same amount", paid.data.trustBalanceCents === trustBefore - REDEEM);
  check("fresh attestation matches the bank after the payout", reattested.data.mintRequestId === null && reattested.data.attestedReservesCents === paid.data.trustBalanceCents && (await read("attestedReserves")) === units(paid.data.trustBalanceCents));
  check("reconciliation event: balanced", reconRedeem.data.recon.status === "balanced", reconRedeem.data.recon.note);
  const state2 = await getState();
  check("reconciliation in state: balanced, nothing pending", state2.recon.status === "balanced" && state2.recon.pendingMintCents === 0 && state2.recon.pendingPayoutCents === 0 && state2.recon.bankReserveCents === state2.recon.onchainSupplyCents,
    JSON.stringify(state2.recon));
  check("every ledger entry in state balances", state2.ledger.entries.length > 0 && state2.ledger.entries.every((e) => e.lines.reduce((s, l) => s + l.debitCents, 0) === e.lines.reduce((s, l) => s + l.creditCents, 0)));
  const cash = state2.ledger.accounts.find((a) => a.code === "1000").balanceCents;
  const outstanding = state2.ledger.accounts.find((a) => a.code === "2000").balanceCents;
  check("ledger cash = bank balance, ledger tokens outstanding = supply", cash === state2.bank.trustBalanceCents && outstanding === state2.token.totalSupplyCents, `${cash} / ${outstanding}`);
  const redeemOrder = ["redeem.requested", "redeem.tokens.received", "redeem.burn.confirmed", "redeem.payout.sent", "attestation.confirmed", "recon.completed", "redeem.completed"]
    .map((t) => events.find((e) => e.type === t && e.flowId === redemptionId).seq);
  check("redemption events in real order", redeemOrder.every((seq, i) => i === 0 || seq > redeemOrder[i - 1]), redeemOrder.join(","));

  /* 10 */
  section("10. Remaining controls: pause, unpause, minter allowance");
  const pause = await issuer("POST", "/api/controls/pause", { body: {}, headers: adminHeaders() });
  const pauseReceipt = await chain.getTransactionReceipt({ hash: pause.txHash });
  check("pause is a real transaction from the pauser key", pauseReceipt.status === "success" && pauseReceipt.from.toLowerCase() === config.roles.pauser.toLowerCase() && (await read("paused")) === true);
  await waitForEvent("control.paused", (d) => d.txHash === pause.txHash);
  const doublePause = await call(ISSUER, "POST", "/api/controls/pause", { body: {}, headers: adminHeaders() });
  check("pausing twice is refused with the contract's reason", doublePause.status === 409 && doublePause.json.message.includes("EnforcedPause"), doublePause.text);
  const unpause = await issuer("POST", "/api/controls/unpause", { body: {}, headers: adminHeaders() });
  await waitForEvent("control.unpaused", (d) => d.txHash === unpause.txHash);
  check("unpaused again", (await read("paused")) === false);
  const allowance = await issuer("POST", "/api/controls/minter-allowance", { body: { allowanceCents: 400_000_000 }, headers: adminHeaders() });
  const allowanceReceipt = await chain.getTransactionReceipt({ hash: allowance.txHash });
  const allowanceEvent = await waitForEvent("control.allowance.set", (d) => d.txHash === allowance.txHash);
  check("minter allowance set by the master minter key", allowanceReceipt.from.toLowerCase() === config.roles.masterMinter.toLowerCase() && (await read("minterAllowance", [config.roles.minter])) === units(400_000_000) && allowanceEvent.data.minterAllowanceCents === 400_000_000);

  /* 11 */
  section("11. Webhook endpoint and event stream");
  const forged = await call(ISSUER, "POST", "/webhooks/bank", {
    headers: { "x-bank-timestamp": String(Math.floor(Date.now() / 1000)), "x-bank-signature": `sha256=${"0".repeat(64)}`, "x-bank-event-id": "evt_forged" },
    body: { id: "evt_forged", type: "account.credited", createdAt: new Date().toISOString(), data: {} },
  });
  check("a webhook with a forged signature is refused", forged.status === 401, forged.text);
  check("the stream sends unnamed messages only", sawNamedEvent === false);
  const blocks = events.filter((e) => e.type === "chain.block");
  // The local devnet streams every block; a fast public chain streams the blocks holding our
  // transactions plus a throttled head, always in increasing order.
  const blocksInOrder = config.chain.isLocalDevnet
    ? blocks.every((b, i) => i === 0 || b.data.number === blocks[i - 1].data.number + 1)
    : blocks.every((b, i) => i === 0 || b.data.number > blocks[i - 1].data.number);
  check("chain.block events streamed, without an SSE id", blocks.length >= 5 && blocksWithId === 0 && blocksInOrder, `${blocks.length} blocks`);
  const persisted = events.filter((e) => e.type !== "chain.block");
  check("persisted events carry their seq as the SSE id, strictly increasing", persisted.every((e, i) => String(e.seq) === e.sseId && (i === 0 || e.seq > persisted[i - 1].seq)));

  const finalState = await getState();
  const replayed = [];
  const replay = openStream(`${ISSUER}/api/events/stream?since=0${streamAuth()}`, (event) => replayed.push(event));
  const replayDeadline = Date.now() + 10_000;
  while (!replayed.some((e) => e.type !== "chain.block" && e.seq >= finalState.lastSeq) && Date.now() < replayDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  replay.close();
  const replayedSeqs = replayed.filter((e) => e.type !== "chain.block").map((e) => e.seq);
  const replayedSet = new Set(replayedSeqs);
  check("?since=0 replays the whole persisted log in order", replayedSeqs.length > 0 && replayedSeqs.every((seq, i) => i === 0 || seq > replayedSeqs[i - 1]) && replayedSet.has(finalState.lastSeq) && persisted.every((e) => replayedSet.has(e.seq)),
    `${replayedSeqs.length} replayed, lastSeq ${finalState.lastSeq}`);
  check("state.recentEvents excludes chain.block and ends at lastSeq", finalState.recentEvents.every((e) => e.type !== "chain.block") && finalState.recentEvents.at(-1).seq === finalState.lastSeq);
  const bankHealth = await bank("GET", "/health");
  check("the bank's own books sum to zero (double entry)", bankHealth.sumOfAllBalancesCents === 0);

  /* ═════════════════════════ Partner sandbox API ═════════════════════════ */

  /* 12 */
  section("12. Staff logins, roles and presenter mode");
  check("every generated staff user can log in", ["treasury", "compliance", "admin"].every((u) => typeof sessions[u] === "string" && sessions[u].startsWith("vss_")));
  const me = await issuer("GET", "/api/auth/me", { headers: bearer("compliance") });
  check("/api/auth/me returns the session's user and roles", me.user.username === "compliance" && me.user.roles.join() === "compliance" && !("password" in me.user), JSON.stringify(me));
  const wrongPassword = await call(ISSUER, "POST", "/api/auth/login", { body: { username: "treasury", password: "not-the-password" } });
  check("a wrong password is refused", wrongPassword.status === 401 && wrongPassword.json.error === "invalid_credentials", wrongPassword.text);
  const extra = await issuer("POST", "/api/auth/login", { body: { username: "treasury", password: STAFF.treasury.password } });
  check("login returns a token, the user and an expiry about 12 hours away", extra.user.username === "treasury" && Math.abs(new Date(extra.expiresAt).getTime() - Date.now() - 12 * 3_600_000) < 120_000, extra.expiresAt);
  await issuer("POST", "/api/auth/logout", { headers: { authorization: `Bearer ${extra.token}` } });
  const afterLogout = await call(ISSUER, "GET", "/api/auth/me", { headers: { authorization: `Bearer ${extra.token}` } });
  check("a logged-out session no longer works", afterLogout.status === 401, afterLogout.text);
  const noAuthPause = await call(ISSUER, "POST", "/api/controls/pause", { body: {} });
  const officerPause = await call(ISSUER, "POST", "/api/controls/pause", { body: {}, headers: bearer("treasury") });
  check("controls without admin are refused (no login 401, officer login 403)", noAuthPause.status === 401 && officerPause.status === 403 && officerPause.json.error === "forbidden", `${noAuthPause.text} / ${officerPause.text}`);
  const officerGuard = await call(ISSUER, "POST", "/api/guards/unbacked-mint", { body: { amountCents: 100_000_000 }, headers: bearer("compliance") });
  check("guards need the admin role too", officerGuard.status === 403, officerGuard.text);
  const anonymousState = await call(ISSUER, "GET", "/api/state");
  if (PRESENTER) {
    check("presenter mode: /api/state is readable without a login (the showroom)", anonymousState.status === 200);
    const presenterState = await call(ISSUER, "GET", "/api/state", { headers: { "x-admin-token": demoEnv.adminToken } });
    check("presenter mode: /api/state accepts the x-admin-token", presenterState.status === 200);
    skip("a non-staff /api/state call is refused", "only outside presenter mode; run the e2e against `npm run demo:testnet` (on a fresh contract) for this check");
  } else {
    check("a non-staff /api/state call is refused (outside presenter mode)", anonymousState.status === 401 && anonymousState.json.error === "unauthorized", anonymousState.text);
    const anonymousStream = openStream(`${ISSUER}/api/events/stream`, () => {});
    await until("the anonymous stream answer", () => anonymousStream.state.status !== null, 10_000, 50);
    anonymousStream.close();
    check("the console event stream needs a login too", anonymousStream.state.status === 401);
    const staffState = await call(ISSUER, "GET", "/api/state", { headers: bearer("compliance") });
    check("any staff login can read /api/state", staffState.status === 200);
  }
  check("new policy fields are served", config.policy.autoApproveMaxCents === 100_000 && config.policy.redemptionApprovalThresholdCents === 1_000_000 && config.policy.redemptionApproverId === "treasury" && config.policy.mintIntentTtlSeconds > 0,
    JSON.stringify(config.policy));
  const keys = (await getState()).keys;
  check("state.keys: gas balance of all six signing keys", keys.length === 6 && keys.every((k) => k.address.toLowerCase() === config.roles[k.role].toLowerCase() && BigInt(k.balanceWei) > 0n && /^\d+\.\d{6}$/.test(k.balanceEth) && k.low === false),
    JSON.stringify(keys));

  /* 12b: the presenter kit, one code instead of every password */
  section("12b. Presenter kit");
  const code = demoEnv.presenterCode;
  const withCode = { "x-presenter-code": code };
  const health = await issuer("GET", "/health");
  check("the issuer says whether it has a presenter kit", health.presenterKit === true, JSON.stringify(health));
  const kitNoCode = await call(ISSUER, "GET", "/api/presenter/kit");
  const kitWrong = await call(ISSUER, "GET", "/api/presenter/kit", { headers: { "x-presenter-code": "not-the-code-not-the-code-0000" } });
  check("the kit is refused without the code and with a wrong one", kitNoCode.status === 401 && kitWrong.status === 401 && kitWrong.json.error === "invalid_presenter_code", `${kitNoCode.text} / ${kitWrong.text}`);
  const kit = await issuer("GET", "/api/presenter/kit", { headers: withCode });
  check(
    "the kit lists every staff login and nothing secret",
    ["treasury", "compliance", "admin"].every((u) => kit.logins.some((l) => l.username === u)) && !/password|hash|salt/i.test(JSON.stringify(kit.logins)),
    JSON.stringify(kit.logins),
  );
  const asCompliance = await issuer("POST", "/api/presenter/login", { headers: withCode, body: { username: "compliance" } });
  const asWho = await issuer("GET", "/api/auth/me", { headers: { authorization: `Bearer ${asCompliance.token}` } });
  check("the code signs in as a staff user: an ordinary session with that user's roles", asCompliance.token.startsWith("vss_") && asWho.user.username === "compliance" && asWho.user.roles.join() === "compliance", JSON.stringify(asWho));
  const complianceControls = await call(ISSUER, "POST", "/api/controls/pause", { body: {}, headers: { authorization: `Bearer ${asCompliance.token}` } });
  check("that session has no more rights than the user (an officer still cannot use the controls)", complianceControls.status === 403, complianceControls.text);
  await issuer("POST", "/api/auth/logout", { headers: { authorization: `Bearer ${asCompliance.token}` } });
  const loginNoCode = await call(ISSUER, "POST", "/api/presenter/login", { body: { username: "admin" } });
  const loginUnknown = await call(ISSUER, "POST", "/api/presenter/login", { headers: withCode, body: { username: "nobody" } });
  check("signing in needs the code (401) and a real staff user (404)", loginNoCode.status === 401 && loginUnknown.status === 404 && loginUnknown.json.error === "unknown_staff_user", `${loginNoCode.text} / ${loginUnknown.text}`);
  const saveNoCode = await call(ISSUER, "POST", "/api/presenter/partner", { body: {} });
  const saveBad = await call(ISSUER, "POST", "/api/presenter/partner", { headers: withCode, body: { name: "x" } });
  check("saving a demo partner needs the code (401) and a whole one (400)", saveNoCode.status === 401 && saveBad.status === 400, `${saveNoCode.text} / ${saveBad.text}`);

  /* 12c: guided-demo stories, no login, power over their own partners only */
  section("12c. Guided-demo stories");
  const storyWallet = privateKeyToAccount(generatePrivateKey());
  const firstOfStory = await issuer("POST", "/api/customers", {
    body: { legalName: `Story Partner ${run} Pte Ltd`, country: "SG", walletAddress: storyWallet.address, bankAccountId: account.id },
  });
  const storyKey = firstOfStory.storyKey;
  check("onboarding with no story key opens a story and returns its key once", typeof storyKey === "string" && storyKey.startsWith("vst_"), JSON.stringify(firstOfStory));
  const withKey = { "x-story-key": storyKey };
  const secondOfStory = await issuer("POST", "/api/customers", {
    headers: withKey,
    body: { legalName: `Story Second ${run} Pte Ltd`, country: "SG", walletAddress: privateKeyToAccount(generatePrivateKey()).address, bankAccountId: account.id },
  });
  check("onboarding with the key joins that story and returns no new key", secondOfStory.storyKey === undefined);
  const storyState = await issuer("GET", "/api/story/state", { headers: withKey });
  const fullState = await getState();
  check(
    "the story's view holds only its own partners and payments, with the issuer-wide totals",
    storyState.customers.length === 2 &&
      storyState.customers.every((c) => [firstOfStory.customer.id, secondOfStory.customer.id].includes(c.id)) &&
      storyState.mintRequests.length === 0 &&
      storyState.token.totalSupplyCents === fullState.token.totalSupplyCents &&
      storyState.recentEvents.every((e) => !e.data?.customer || [firstOfStory.customer.id, secondOfStory.customer.id].includes(e.data.customer.id)),
    `${storyState.customers.length} partners, ${storyState.mintRequests.length} mints`,
  );
  const anonymous = await issuer("GET", "/api/story/state");
  check("with no key the view holds the totals and no partner", anonymous.customers.length === 0 && anonymous.mintRequests.length === 0 && anonymous.holders.every((h) => h.customerId === null));
  const othersMint = await call(ISSUER, "POST", `/api/mint-requests/${mint1}/approve`, { headers: withKey, body: { approverId: "treasury" } });
  check("a story cannot approve another partner's payment (403)", othersMint.status === 403 && othersMint.json.error === "not_your_story", othersMint.text);
  const othersWallet = await call(ISSUER, "POST", "/api/controls/freeze", { headers: withKey, body: { address: wallet.address } });
  check("a story cannot freeze another partner's wallet (403)", othersWallet.status === 403 && othersWallet.json.error === "not_your_story", othersWallet.text);
  const storyPause = await call(ISSUER, "POST", "/api/controls/pause", { headers: withKey, body: {} });
  check("a story cannot pause the coin", storyPause.status === 401, storyPause.text);
  const wrongKey = await call(ISSUER, "POST", `/api/mint-requests/${mint1}/approve`, { headers: { "x-story-key": "vst_not-a-real-key" }, body: { approverId: "treasury" } });
  check("an unknown story key is refused (401)", wrongKey.status === 401 && wrongKey.json.error === "invalid_story_key", wrongKey.text);
  const ownFreeze = await call(ISSUER, "POST", "/api/controls/freeze", { headers: withKey, body: { address: storyWallet.address } });
  const ownUnfreeze = await call(ISSUER, "POST", "/api/controls/unfreeze", { headers: withKey, body: { address: storyWallet.address } });
  check("a story freezes and unfreezes its own partner's wallet", ownFreeze.status === 200 && ownUnfreeze.status === 200, `${ownFreeze.text} / ${ownUnfreeze.text}`);

  /* 13 */
  section("13. Admin creates partners; wallets are screened");
  const receiver = await startReceiver();
  const hookUrl = `http://${process.env.E2E_WEBHOOK_HOST ?? "127.0.0.1"}:${receiver.address().port}/vanda`;
  const walletA = privateKeyToAccount(generatePrivateKey());
  const noAdminPartner = await call(ISSUER, "POST", "/api/partners", { body: { name: `Nope ${run}`, country: "SG" }, headers: bearer("treasury") });
  check("only an admin can create partners", noAdminPartner.status === 403, noAdminPartner.text);
  const partnerA = (await call(ISSUER, "POST", "/api/partners", { body: { name: `Marina Payments ${run} Pte Ltd`, country: "SG", walletAddress: walletA.address }, headers: adminHeaders() }));
  check("partner created: 201 with API key and bank login, shown once", partnerA.status === 201 && /^vsk_test_[A-Za-z0-9_-]{20,}$/.test(partnerA.json.apiKey) && partnerA.json.bank.accountSecret.length > 20 && partnerA.json.bank.baseUrl === config.bank.baseUrl, partnerA.text);
  const A = partnerA.json;
  const keyA = { authorization: `Bearer ${A.apiKey}` };
  check("partner screened and active, with a standing virtual account and its first wallet active", A.partner.status === "active" && /^\d+$/.test(A.partner.bank.standingVirtualAccountNumber) && A.partner.wallets.length === 1 && A.partner.wallets[0].status === "active" && A.partner.wallets[0].address === walletA.address,
    JSON.stringify(A.partner));
  check("partner limits default to S$1,000,000 outstanding and 50 flows a day", A.partner.limits.maxOutstandingCents === 100_000_000 && A.partner.limits.maxFlowsPerDay === 50);
  const bankA = { "x-account-secret": A.bank.accountSecret };
  const bankAccountA = await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA });
  check("the partner's own bank account was opened at the bank, through its API", bankAccountA.account.id === A.partner.bank.accountId && bankAccountA.account.balanceCents === 0);
  const partnersList = await issuer("GET", "/api/partners", { headers: adminHeaders() });
  check("GET /api/partners lists it", partnersList.partners.some((p) => p.id === A.partner.id));
  const B = (await issuer("POST", "/api/partners", { body: { name: `Orchard Remit ${run} Pte Ltd`, country: "SG" }, headers: adminHeaders() }));
  const keyB = { authorization: `Bearer ${B.apiKey}` };
  check("a partner can be created without a wallet", B.partner.status === "active" && B.partner.wallets.length === 0);

  const v1 = (key, method, pathname, options = {}) => call(ISSUER, method, `/v1${pathname}`, { ...options, headers: { ...key, ...(options.headers ?? {}) } });
  const me1 = await v1(keyA, "GET", "/partner");
  check("GET /v1/partner with the API key", me1.status === 200 && me1.json.partner.id === A.partner.id && me1.json.partner.name === A.partner.name);
  const badKey = await v1({ authorization: "Bearer vsk_test_not-a-real-key" }, "GET", "/partner");
  check("a wrong API key is refused", badKey.status === 401 && badKey.json.error === "unauthorized");

  const publicConfig = await issuer("GET", "/v1/config");
  check("GET /v1/config: public values a partner needs, matching the console config",
    publicConfig.permitSpender === config.roles.minter && publicConfig.token.address === tokenAddress && publicConfig.token.name === config.token.name && publicConfig.chain.id === config.chain.id && publicConfig.chain.rpcUrl === config.chain.rpcUrl && publicConfig.chain.confirmations === config.chain.confirmations && JSON.stringify(publicConfig.policy) === JSON.stringify(config.policy) && publicConfig.bank.baseUrl === config.bank.baseUrl && !("roles" in publicConfig) && !("sanctions" in publicConfig),
    JSON.stringify(publicConfig).slice(0, 400));
  check("the RPC in /v1/config answers with the chain id", (await createPublicClient({ transport: viemHttp(publicConfig.chain.rpcUrl) }).getChainId()) === publicConfig.chain.id);

  const endpoint = await v1(keyA, "POST", "/webhook-endpoints", { body: { url: hookUrl } });
  check("webhook endpoint registered; secret shown once", endpoint.status === 201 && endpoint.json.secret.startsWith("whsec_") && endpoint.json.endpoint.url === hookUrl, endpoint.text);
  const hookSecret = endpoint.json.secret;
  const badHook = await v1(keyA, "POST", "/webhook-endpoints", { body: { url: "ftp://example.com/x" } });
  check("a non-http webhook URL is refused", badHook.status === 400, badHook.text);

  // Partner A's own event stream (Authorization header) and partner B's (?access_token=).
  const eventsA = [];
  const streamA = openStream(`${ISSUER}/v1/events/stream`, (event) => {
    eventsA.push(event);
    for (const waiter of [...waiters]) waiter();
  }, keyA);
  const eventsB = [];
  const streamB = openStream(`${ISSUER}/v1/events/stream?since=0&access_token=${encodeURIComponent(B.apiKey)}`, (event) => eventsB.push(event));

  const walletA2 = privateKeyToAccount(generatePrivateKey());
  const reg = await v1(keyA, "POST", "/wallets", { body: { address: walletA2.address, label: "Second wallet" } });
  check("a clean wallet is registered and screened before the answer", reg.status === 201 && reg.json.wallet.status === "active" && reg.json.wallet.screening.outcome === "clear" && reg.json.wallet.screening.walletChecked === walletA2.address && reg.json.wallet.label === "Second wallet", reg.text);
  const regListed = await v1(keyA, "POST", "/wallets", { body: { address: listed.address } });
  check("registering a real OFAC-listed wallet is blocked", regListed.status === 201 && regListed.json.wallet.status === "blocked" && regListed.json.wallet.screening.walletHit === true && regListed.json.wallet.screening.walletListedName === listed.listedName, regListed.text);
  const regAgain = await v1(keyA, "POST", "/wallets", { body: { address: walletA2.address } });
  check("the same wallet cannot be registered twice", regAgain.status === 409 && regAgain.json.error === "wallet_already_registered", regAgain.text);
  const walletsA = await v1(keyA, "GET", "/wallets");
  check("GET /v1/wallets lists all three with their status", walletsA.json.wallets.map((w) => w.status).join() === "active,active,blocked");
  const toBlocked = await v1(keyA, "POST", "/mints", { body: { amountCents: 50_000, walletAddress: listed.address } });
  check("a mint to a blocked wallet is refused", toBlocked.status === 409 && toBlocked.json.error === "wallet_not_active", toBlocked.text);
  const toStranger = await v1(keyA, "POST", "/mints", { body: { amountCents: 50_000, walletAddress: privateKeyToAccount(generatePrivateKey()).address } });
  check("a mint to a wallet that is not registered is refused", toStranger.status === 422 && toStranger.json.error === "wallet_not_registered", toStranger.text);
  await waitForWebhook("wallet.activated", (p) => p.data.wallet.address === walletA2.address);
  const blockedHook = await waitForWebhook("wallet.blocked", (p) => p.data.wallet.address.toLowerCase() === listed.address.toLowerCase());
  check("wallet.activated and wallet.blocked webhooks delivered", blockedHook.json.data.wallet.status === "blocked");

  const fundA = await bank("POST", `/accounts/${A.bank.accountId}/sandbox-fund`, { body: { amountCents: 10_000_000 }, headers: bankA });
  check("the partner funds its sandbox bank account through the bank API", fundA.account.balanceCents === 10_000_000);

  // Created now, checked after it has expired (section 17).
  const TTL = config.policy.mintIntentTtlSeconds;
  const expiring = TTL <= 120 ? (await v1(keyA, "POST", "/mints", { body: { amountCents: 10_000, walletAddress: walletA.address } })).json.mint : null;

  /* 14 */
  section("14. Mint intent, bank transfer with the reference, approval by policy");
  const intentBody = { amountCents: 60_000, walletAddress: walletA.address }; // asks for S$600
  const idemKey = `e2e-${run}-1`;
  const intent = await v1(keyA, "POST", "/mints", { body: intentBody, headers: { "idempotency-key": idemKey } });
  check("intent created: awaiting_funds with a reference, deposit instructions and expiry", intent.status === 201 && intent.json.mint.status === "awaiting_funds" && /^VSGD-[0-9A-Z]{10}$/.test(intent.json.mint.reference) && intent.json.mint.bankTxnId === null && intent.json.mint.requestedAmountCents === 60_000,
    intent.text);
  const m1 = intent.json.mint;
  const di = m1.depositInstructions;
  check("deposit instructions: the partner's standing virtual account plus the reference", di.virtualAccountNumber === A.partner.bank.standingVirtualAccountNumber && di.reference === m1.reference && di.amountCents === 60_000 && di.bankBaseUrl === config.bank.baseUrl && di.expiresAt === m1.expiresAt,
    JSON.stringify(di));
  check("expiry is the configured TTL away", Math.abs(new Date(m1.expiresAt).getTime() - new Date(m1.createdAt).getTime() - TTL * 1000) < 2000);
  const trackUrl = new URL(m1.trackingUrl);
  const trackToken = trackUrl.searchParams.get("t");
  const expectedToken = crypto.createHmac("sha256", demoEnv.trackingSecret).update(m1.id).digest("base64url");
  check("trackingUrl = PUBLIC_WEB_URL/flows/<id>?t=<base64url HMAC>", m1.trackingUrl.startsWith(`${demoEnv.webUrl}/flows/${m1.id}?t=`) && trackToken === expectedToken, m1.trackingUrl);
  const replayIntent = await v1(keyA, "POST", "/mints", { body: intentBody, headers: { "idempotency-key": idemKey } });
  check("idempotency: the same key and body return the same mint", replayIntent.status === 201 && replayIntent.json.mint.id === m1.id && replayIntent.headers.get("idempotent-replayed") === "true", replayIntent.text);
  const conflict = await v1(keyA, "POST", "/mints", { body: { ...intentBody, amountCents: 60_001 }, headers: { "idempotency-key": idemKey } });
  check("idempotency: the same key with a different body is 409", conflict.status === 409 && conflict.json.error === "idempotency_conflict", conflict.text);
  const listMints = await v1(keyA, "GET", "/mints?status=awaiting_funds");
  check("the repeat did not create a second mint", listMints.json.mints.filter((m) => m.requestedAmountCents === 60_000).length === 1);

  const flowPath = (id, token) => `/v1/flows/${id}?t=${encodeURIComponent(token)}`;
  const waitingFlow = await issuer("GET", flowPath(m1.id, trackToken));
  const stepOf = (flow, key) => flow.steps.find((s) => s.key === key);
  check("FlowView while waiting for money: all seven steps, in order", waitingFlow.kind === "issuance" && waitingFlow.steps.map((s) => s.key).join() === "requested,funds,checks,approval,attestation,mint,delivered" && waitingFlow.status === "awaiting_funds");
  check("FlowView while waiting: requested done by the partner, funds waiting for the transfer, the rest pending",
    stepOf(waitingFlow, "requested").state === "done" && stepOf(waitingFlow, "requested").actor.kind === "partner" && stepOf(waitingFlow, "funds").state === "waiting" && stepOf(waitingFlow, "funds").waitingFor.includes(m1.reference) && waitingFlow.steps.slice(2).every((s) => s.state === "pending") && waitingFlow.depositInstructions.reference === m1.reference,
    JSON.stringify(waitingFlow.steps.map((s) => [s.key, s.state])));
  check("FlowView names the API call that created it", waitingFlow.request && waitingFlow.request.method === "POST" && waitingFlow.request.path === "/v1/mints" && waitingFlow.request.idempotencyKey === idemKey && waitingFlow.request.flowId === m1.id);
  const wrongTrack = await call(ISSUER, "GET", flowPath(m1.id, `${trackToken.slice(0, -2)}xx`));
  const unknownFlow = await call(ISSUER, "GET", flowPath("mint_0000000000000000", trackToken));
  check("a wrong tracking token is 404, exactly like an unknown flow", wrongTrack.status === 404 && unknownFlow.status === 404 && wrongTrack.text === unknownFlow.text, wrongTrack.text);
  const wrongStream = openStream(`${ISSUER}${flowPath(m1.id, "nope")}`.replace(`/flows/${m1.id}?`, `/flows/${m1.id}/stream?`), () => {});
  await until("the wrong-token stream answer", () => wrongStream.state.status !== null, 10_000, 50);
  wrongStream.close();
  check("the flow stream with a wrong token is 404 too", wrongStream.state.status === 404);

  const flowEvents = [];
  const flowStream = openStream(`${ISSUER}/v1/flows/${m1.id}/stream?t=${encodeURIComponent(trackToken)}&since=0`, (event) => {
    flowEvents.push(event);
    for (const waiter of [...waiters]) waiter();
  });

  const RECEIVED = 50_000; // the partner sends S$500, less than it asked for
  const pay1 = await bank("POST", "/transfers", {
    headers: bankA,
    body: { fromAccountId: A.bank.accountId, toVirtualAccountNumber: di.virtualAccountNumber, amountCents: RECEIVED, reference: `Payment ${m1.reference}` },
  });
  const done1 = await waitForEvent("mint.completed", (d) => d.mintRequest.id === m1.id);
  const m1Done = (await v1(keyA, "GET", `/mints/${m1.id}`)).json.mint;
  check("the amount actually received is minted; requested and received both recorded", m1Done.status === "completed" && m1Done.amountCents === RECEIVED && m1Done.requestedAmountCents === 60_000 && m1Done.bankTxnId === pay1.txn.id && m1Done.depositInstructions === null,
    JSON.stringify(m1Done));
  check("approved by policy, not by a person: approver 'policy' with the rule as its label", m1Done.approvalMode === "policy" && m1Done.approvals.length === 1 && m1Done.approvals[0].approverId === "policy" && m1Done.approvals[0].approverLabel === "Policy: auto-approve up to S$1,000.00",
    JSON.stringify(m1Done.approvals));
  check("no officer was asked: no awaiting_approval event for it", !events.some((e) => e.type === "mint.awaiting_approval" && e.flowId === m1.id));
  check("the coins are in the partner's wallet on-chain", (await read("balanceOf", [walletA.address])) === units(RECEIVED));
  const m1Receipt = await chain.getTransactionReceipt({ hash: m1Done.mintTxHash });
  check("mint transaction mined from the minter key to the partner's wallet", m1Receipt.status === "success" && m1Receipt.from.toLowerCase() === config.roles.minter.toLowerCase());
  const conf = config.chain.confirmations;
  const confirmedEvent = events.find((e) => e.type === "mint.tx.confirmed" && e.flowId === m1.id);
  const deepEnough = blockSeenAt.get(confirmedEvent.data.blockNumber + conf - 1);
  // This side looks for new blocks every BLOCK_POLL_MS, so the issuer may see the same block up to that much sooner.
  check(`the mint counted as done only after ${conf} confirmation(s)`, deepEnough !== undefined && deepEnough <= confirmedEvent.receivedAt + BLOCK_POLL_MS,
    `block ${confirmedEvent.data.blockNumber + conf - 1} seen at ${deepEnough}, event at ${confirmedEvent.receivedAt}`);

  const doneFlow = await issuer("GET", flowPath(m1.id, trackToken));
  check("FlowView at the end: every step done", doneFlow.status === "completed" && doneFlow.steps.every((s) => s.state === "done"), JSON.stringify(doneFlow.steps.map((s) => [s.key, s.state])));
  check("FlowView: the approval step says it was a rule, not a person", stepOf(doneFlow, "approval").actor.kind === "policy" && /rule, not a person/.test(stepOf(doneFlow, "approval").detail));
  check("FlowView: checks listed, refs carry the real hashes and bank transaction",
    stepOf(doneFlow, "checks").checks.length === 4 && stepOf(doneFlow, "mint").refs.some((r) => r.kind === "tx" && r.value === m1Done.mintTxHash) && stepOf(doneFlow, "attestation").refs.some((r) => r.kind === "tx" && r.value === m1Done.attestationTxHash) && stepOf(doneFlow, "funds").refs.some((r) => r.kind === "bank_txn" && r.value === pay1.txn.id));
  check("FlowView: explorer links exactly when the chain has an explorer", doneFlow.steps.flatMap((s) => s.refs).filter((r) => r.kind === "tx").every((r) => (config.chain.explorerTxUrl ? r.url === `${config.chain.explorerTxUrl}${r.value}` : r.url === null)));
  const labels = doneFlow.messages.map((m) => m.label);
  check("FlowView messages: API call, bank transfer and notice, ledger, rule approval, attestReserves, mint, delivery",
    labels[0] === "POST /v1/mints" && labels.some((l) => l.startsWith("Bank transfer S$500.00")) && labels.includes("Bank notice (signed)") && labels.some((l) => l.startsWith("Ledger:")) && labels.some((l) => l.startsWith("Approved by rule")) && labels.some((l) => l.startsWith("attestReserves(")) && labels.includes("mint() tx") && labels.some((l) => l.startsWith("+500.00 VSGD")),
    JSON.stringify(labels));
  const flowSeqs = new Set(events.filter((e) => e.flowId === m1.id).map((e) => e.seq));
  check("every message comes from a real event of this flow, in time order", doneFlow.messages.every((m) => flowSeqs.has(m.seq)) && doneFlow.messages.every((m, i) => i === 0 || m.at >= doneFlow.messages[i - 1].at));
  await until("the flow stream to deliver mint.completed", () => flowEvents.some((e) => e.type === "mint.completed"), 20_000, 50);
  check("the flow stream delivers this flow's events, and only these", flowEvents.some((e) => e.type === "bank.deposit.received") && flowEvents.filter((e) => e.type !== "chain.block").every((e) => e.flowId === m1.id));
  await until("the flow stream to carry the mint's block", () => flowEvents.some((e) => e.type === "chain.block" && e.data.txHashes.includes(m1Done.mintTxHash)), 30_000, 100);
  check("the flow stream carries chain.block for the block holding its mint transaction", true);

  const createdHook = await waitForWebhook("mint.created", (p) => p.data.mint.id === m1.id);
  const fundsHook = await waitForWebhook("mint.funds_received", (p) => p.data.mint.id === m1.id);
  const completedHook = await waitForWebhook("mint.completed", (p) => p.data.mint.id === m1.id);
  check("webhooks mint.created, mint.funds_received, mint.completed arrived at the partner's endpoint", createdHook && fundsHook && completedHook.json.data.mint.status === "completed");
  check("every webhook is signed as documented (v1 HMAC of timestamp.body with the endpoint secret)", received.filter((d) => !d.refused).every((d) => signatureValid(d, hookSecret) && d.headers["x-vanda-event-id"] === d.json.id), JSON.stringify(received.map((d) => d.headers["x-vanda-signature"])));
  check("a forged signature would not verify", !signatureValid({ ...completedHook, raw: completedHook.raw.replace("completed", "c0mpleted") }, hookSecret));
  const deliveries = (await v1(keyA, "GET", "/webhook-deliveries?limit=100")).json.deliveries;
  const retried = deliveries.find((d) => d.attempts >= 2 && d.deliveredAt);
  check("a refused delivery was retried with backoff and then delivered", received[0].refused === true && retried !== undefined && retried.lastStatusCode === 200, JSON.stringify(deliveries.slice(-3)));
  check("GET /v1/webhook-deliveries shows the deliveries for this mint", ["mint.created", "mint.funds_received", "mint.completed"].every((t) => deliveries.some((d) => d.flowId === m1.id && d.eventType === t && d.deliveredAt && d.endpointHost === new URL(hookUrl).host)));
  check("webhook.failed and webhook.delivered events were emitted", events.some((e) => e.type === "webhook.failed") && events.some((e) => e.type === "webhook.delivered" && e.flowId === m1.id));
  const requests = (await v1(keyA, "GET", "/requests?limit=200")).json.requests;
  const createReq = requests.find((r) => r.method === "POST" && r.path === "/v1/mints" && r.flowId === m1.id && r.statusCode === 201);
  const conflictReq = requests.find((r) => r.method === "POST" && r.path === "/v1/mints" && r.statusCode === 409);
  check("request log: every call recorded with status, duration, idempotency key and flow", createReq && createReq.idempotencyKey === idemKey && createReq.durationMs >= 0 && createReq.body.amountCents === 60_000 && conflictReq.errorCode === "idempotency_conflict" && requests.some((r) => r.method === "GET" && r.path === `/v1/mints/${m1.id}` && r.body === null));
  check("request log: POSTs emitted api.request events tied to the flow", events.some((e) => e.type === "api.request" && e.flowId === m1.id && e.data.request.path === "/v1/mints"));

  /* 15 */
  section("15. S$50,000: two different staff logins");
  const BIGMINT = 5_000_000;
  const bigIntent = (await v1(keyA, "POST", "/mints", { body: { amountCents: BIGMINT, walletAddress: walletA.address } })).json.mint;
  const bigToken = new URL(bigIntent.trackingUrl).searchParams.get("t");
  await bank("POST", "/transfers", { headers: bankA, body: { fromAccountId: A.bank.accountId, toVirtualAccountNumber: di.virtualAccountNumber, amountCents: BIGMINT, reference: bigIntent.reference } });
  const bigAwaiting = await waitForEvent("mint.awaiting_approval", (d) => d.mintRequest.id === bigIntent.id);
  check("two approvals required, by officers", bigAwaiting.data.mintRequest.requiredApprovals === 2 && bigAwaiting.data.mintRequest.approvalMode === "officers");
  const waitingApproval = await issuer("GET", flowPath(bigIntent.id, bigToken));
  check("FlowView while waiting for officers: approval waiting for two different officers, later steps pending",
    stepOf(waitingApproval, "funds").state === "done" && stepOf(waitingApproval, "checks").state === "done" && stepOf(waitingApproval, "approval").state === "waiting" && /Two different officers/.test(stepOf(waitingApproval, "approval").waitingFor) && stepOf(waitingApproval, "attestation").state === "pending",
    JSON.stringify(waitingApproval.steps.map((s) => [s.key, s.state, s.waitingFor])));
  const queue = await issuer("GET", "/api/approvals", { headers: bearer("treasury") });
  check("GET /api/approvals lists it for the officers", queue.mints.some((m) => m.id === bigIntent.id));
  const staffApprove = (id, user) => call(ISSUER, "POST", `/api/mint-requests/${id}/approve`, { body: {}, headers: bearer(user) });
  const firstStaff = await staffApprove(bigIntent.id, "treasury");
  check("treasury login approves: approverId from the session, label with the person's name", firstStaff.status === 200 && firstStaff.json.mintRequest.approvals.length === 1 && firstStaff.json.mintRequest.approvals[0].approverId === "treasury" && firstStaff.json.mintRequest.approvals[0].approverLabel === `Treasury officer (${STAFF.treasury.displayName})`,
    firstStaff.text);
  const sameLogin = await staffApprove(bigIntent.id, "treasury");
  check("the same login twice is refused", sameLogin.status === 409 && sameLogin.json.error === "approver_already_approved", sameLogin.text);
  const adminApprove = await staffApprove(bigIntent.id, "admin");
  check("an admin without an officer role cannot approve", adminApprove.status === 403);
  check("one approval mints nothing", (await read("balanceOf", [walletA.address])) === units(RECEIVED));
  const secondStaff = await staffApprove(bigIntent.id, "compliance");
  check("compliance login approves: two different people, approved", secondStaff.status === 200 && secondStaff.json.mintRequest.status === "approved" && secondStaff.json.mintRequest.approvals[1].approverLabel === `Compliance officer (${STAFF.compliance.displayName})`, secondStaff.text);
  await waitForEvent("mint.completed", (d) => d.mintRequest.id === bigIntent.id);
  check("S$50,000 minted to the partner's wallet", (await read("balanceOf", [walletA.address])) === units(RECEIVED + BIGMINT));
  const bigFlow = await issuer("GET", flowPath(bigIntent.id, bigToken));
  check("FlowView: officers approved, by name; every step done", bigFlow.steps.every((s) => s.state === "done") && stepOf(bigFlow, "approval").actor.kind === "officer" && stepOf(bigFlow, "approval").actor.label.includes(STAFF.treasury.displayName) && stepOf(bigFlow, "approval").actor.label.includes(STAFF.compliance.displayName));
  check("FlowView messages: two approvals from the officers lane", bigFlow.messages.filter((m) => m.from === "officers" && m.to === "issuer").length === 2);

  /* 16 */
  section("16. A payment quoting a wrong reference is sent back");
  const beforeWrong = (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents;
  const wrongPay = await bank("POST", "/transfers", { headers: bankA, body: { fromAccountId: A.bank.accountId, toVirtualAccountNumber: di.virtualAccountNumber, amountCents: 12_345, reference: "VSGD-ZZZZZZZZZZ" } });
  check("the transfer left the partner's account", wrongPay.txn.amountCents === 12_345);
  await until("the wrong-reference payment to come back", async () => (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents === beforeWrong, 30_000);
  check("refunded to the sender: the partner's balance is back", true);
  check("no mint was created for it", !(await v1(keyA, "GET", "/mints?limit=200")).json.mints.some((m) => m.bankTxnId === wrongPay.txn.id));
  const refundLedger = await waitForEvent("ledger.posted", (d) => d.entry.lines.some((l) => l.accountCode === "2900" && l.debitCents === 12_345));
  check("the ledger held it as unallocated and posted its return", refundLedger !== undefined);

  /* 17 */
  section("17. An unpaid intent expires; a late payment is sent back");
  if (!expiring) {
    skip("an expired intent (short TTL) expires and a late payment is refunded", `mintIntentTtlSeconds is ${TTL}; start the stack with MINT_INTENT_TTL_SECONDS=30 to run this`);
  } else {
    const expiredEvent = await waitForEvent("mint.expired", (d) => d.mintRequest.id === expiring.id, (TTL + 30) * 1000);
    const expiredMint = (await v1(keyA, "GET", `/mints/${expiring.id}`)).json.mint;
    check("the intent expired after its TTL", expiredMint.status === "expired" && expiredMint.depositInstructions === null && new Date(expiredEvent.at).getTime() >= new Date(expiring.expiresAt).getTime(), JSON.stringify(expiredMint));
    await waitForWebhook("mint.expired", (p) => p.data.mint.id === expiring.id);
    check("webhook mint.expired delivered", true);
    const beforeLate = (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents;
    await bank("POST", "/transfers", { headers: bankA, body: { fromAccountId: A.bank.accountId, toVirtualAccountNumber: di.virtualAccountNumber, amountCents: 10_000, reference: expiring.reference } });
    await until("the late payment to come back", async () => (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents === beforeLate, 30_000);
    check("a late payment quoting the expired reference is refunded to the sender", true);
    // The return is booked just after the bank pays it out, so the tracker shows it a moment later.
    const expiredFlow = await until(
      "the tracker to show the return",
      async () => {
        const view = await issuer("GET", flowPath(expiring.id, new URL(expiring.trackingUrl).searchParams.get("t")));
        return view.messages.some((m) => m.label.startsWith("Return S$100.00")) ? view : null;
      },
      20_000,
    );
    check("FlowView of the expired intent: funds failed, later steps skipped, the returned payment named",
      expiredFlow.status === "expired" && stepOf(expiredFlow, "funds").state === "failed" && /expired/.test(stepOf(expiredFlow, "funds").detail) && /returned to the sender/.test(stepOf(expiredFlow, "funds").detail) && expiredFlow.steps.slice(2).every((s) => s.state === "skipped") && expiredFlow.depositInstructions === null,
      JSON.stringify(expiredFlow.steps.map((s) => [s.key, s.state, s.detail])));
    check("FlowView messages show the late transfer and its return", expiredFlow.messages.some((m) => m.label.startsWith("Bank transfer S$100.00")) && expiredFlow.messages.some((m) => m.label.startsWith("Return S$100.00")));
  }

  /* 18 */
  section("18. Sandbox limits");
  const walletC = privateKeyToAccount(generatePrivateKey());
  const C = await issuer("POST", "/api/partners", {
    body: { name: `Tanjong Cargo ${run} Pte Ltd`, country: "SG", walletAddress: walletC.address, limits: { maxOutstandingCents: 100_000, maxFlowsPerDay: 1 } },
    headers: adminHeaders(),
  });
  const keyC = { authorization: `Bearer ${C.apiKey}` };
  const bankC = { "x-account-secret": C.bank.accountSecret };
  check("partner created with its own limits", C.partner.limits.maxOutstandingCents === 100_000 && C.partner.limits.maxFlowsPerDay === 1);
  const overCap = await v1(keyC, "POST", "/mints", { body: { amountCents: 200_000, walletAddress: walletC.address } });
  check("an intent above the outstanding cap is refused", overCap.status === 422 && overCap.json.error === "limit_exceeded", overCap.text);
  const tooLow = await v1(keyC, "POST", "/mints", { body: { amountCents: 500, walletAddress: walletC.address } });
  check("an intent below the minimum mint is refused", tooLow.status === 422 && tooLow.json.error === "limit_exceeded", tooLow.text);
  const cIntent = await v1(keyC, "POST", "/mints", { body: { amountCents: 50_000, walletAddress: walletC.address } });
  check("an intent within the limits is accepted", cIntent.status === 201, cIntent.text);
  const overFlows = await v1(keyC, "POST", "/mints", { body: { amountCents: 10_000, walletAddress: walletC.address } });
  check("a second flow in 24 hours is refused (maxFlowsPerDay 1)", overFlows.status === 422 && overFlows.json.error === "limit_exceeded", overFlows.text);
  await bank("POST", `/accounts/${C.bank.accountId}/sandbox-fund`, { body: { amountCents: 500_000 }, headers: bankC });
  const beforeOver = (await bank("GET", `/accounts/${C.bank.accountId}`, { headers: bankC })).account.balanceCents;
  // Pays S$1,500 against a S$500 intent: what arrives is above the S$1,000 cap, so it is refunded.
  await bank("POST", "/transfers", { headers: bankC, body: { fromAccountId: C.bank.accountId, toVirtualAccountNumber: C.partner.bank.standingVirtualAccountNumber, amountCents: 150_000, reference: cIntent.json.mint.reference } });
  const cRejected = await waitForEvent("mint.rejected", (d) => d.mintRequest.id === cIntent.json.mint.id);
  const limitCheck = cRejected.data.mintRequest.checks.find((c) => c.name === "Within mint limits");
  check("limits checked again when the money arrives: over the cap, refunded", cRejected.data.mintRequest.amountCents === 150_000 && limitCheck.ok === false && /sandbox cap/.test(limitCheck.detail) && typeof cRejected.data.refundBankTxnId === "string", JSON.stringify(cRejected.data.mintRequest.checks));
  check("the partner's bank balance is back", (await bank("GET", `/accounts/${C.bank.accountId}`, { headers: bankC })).account.balanceCents === beforeOver);
  check("nothing minted to the capped partner", (await read("balanceOf", [walletC.address])) === 0n);
  const cFlow = await issuer("GET", flowPath(cIntent.json.mint.id, new URL(cIntent.json.mint.trackingUrl).searchParams.get("t")));
  check("FlowView: checks failed with the refund named, later steps skipped", stepOf(cFlow, "checks").state === "failed" && /refunded/.test(stepOf(cFlow, "checks").detail) && cFlow.steps.slice(3).every((s) => s.state === "skipped"));
  const cRedeem = await v1(keyC, "POST", "/redemptions", { body: { walletAddress: walletC.address, amountCents: 1_000, permit: await signPermitFor(walletC, 1_000) } });
  check("redemptions count against the daily limit too", cRedeem.status === 422 && cRedeem.json.error === "limit_exceeded", cRedeem.text);
  const fundToCap = await call(BANK, "POST", `/accounts/${C.bank.accountId}/sandbox-fund`, { body: { amountCents: 99_500_000 }, headers: bankC });
  const fundOverCap = await call(BANK, "POST", `/accounts/${C.bank.accountId}/sandbox-fund`, { body: { amountCents: 100 }, headers: bankC });
  check("the bank caps sandbox funding at S$1,000,000 per account per 24 hours", fundToCap.status === 200 && fundOverCap.status === 422 && fundOverCap.json.error === "sandbox_fund_limit_exceeded", `${fundToCap.status} ${fundOverCap.text}`);

  /* 19 */
  section("19. Redemption below the threshold: no person involved");
  const REDEEM_SMALL = 30_000; // S$300
  const invalidPermit = await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: REDEEM_SMALL + 1, permit: await signPermitFor(walletA, REDEEM_SMALL) } });
  check("a permit for a different amount is refused before anything is sent", invalidPermit.status === 422 && invalidPermit.json.error === "permit_invalid", invalidPermit.text);
  const wrongSpender = await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: REDEEM_SMALL, permit: await signPermitFor(walletA, REDEEM_SMALL, config.roles.attestor) } });
  check("a permit to the wrong spender is refused", wrongSpender.status === 422 && wrongSpender.json.error === "permit_invalid", wrongSpender.text);
  const tooMuch = await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: 900_000_000, permit: await signPermitFor(walletA, 900_000_000) } });
  check("more than the wallet holds is refused", tooMuch.status === 422 && tooMuch.json.error === "insufficient_token_balance", tooMuch.text);
  const bankA0 = (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents;
  const smallRedeem = await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: REDEEM_SMALL, permit: await signPermitFor(walletA, REDEEM_SMALL) }, headers: { "idempotency-key": `e2e-${run}-r1` } });
  check("redemption accepted: requested, no approval required", smallRedeem.status === 201 && smallRedeem.json.redemption.status === "requested" && smallRedeem.json.redemption.requiredApprovals === 0 && smallRedeem.json.redemption.payoutAccountId === A.bank.accountId, smallRedeem.text);
  const r1 = smallRedeem.json.redemption;
  await waitForEvent("redeem.completed", (d) => d.redemption.id === r1.id);
  check("completed untouched: no awaiting_approval, no approval event", !events.some((e) => (e.type === "redeem.awaiting_approval" || e.type === "redeem.approval.recorded") && e.flowId === r1.id));
  check("coins left the wallet and were burned", (await read("balanceOf", [walletA.address])) === units(RECEIVED + BIGMINT - REDEEM_SMALL) && (await read("balanceOf", [config.roles.minter])) === 0n);
  check("cash arrived in the partner's bank account", (await bank("GET", `/accounts/${A.bank.accountId}`, { headers: bankA })).account.balanceCents === bankA0 + REDEEM_SMALL);
  const r1Flow = await issuer("GET", flowPath(r1.id, new URL(r1.trackingUrl).searchParams.get("t")));
  check("FlowView: approval skipped, every other step done", r1Flow.kind === "redemption" && r1Flow.steps.map((s) => s.key).join() === "requested,checks,collect,approval,burn,payout,settled" && stepOf(r1Flow, "approval").state === "skipped" && r1Flow.steps.filter((s) => s.key !== "approval").every((s) => s.state === "done"),
    JSON.stringify(r1Flow.steps.map((s) => [s.key, s.state])));
  check("FlowView: checks include the permit, messages include permit, transferFrom, burn and the payout",
    stepOf(r1Flow, "checks").checks.some((c) => c.name === "Permit valid") && ["permit() tx", "transferFrom() tx", "burn() tx"].every((l) => r1Flow.messages.some((m) => m.label === l)) && r1Flow.messages.some((m) => m.label === `Payout ${sgd(REDEEM_SMALL)}`));
  await waitForWebhook("redemption.completed", (p) => p.data.redemption.id === r1.id);
  check("webhook redemption.completed delivered", true);

  /* 20 */
  section("20. Redemption above the threshold: coins held, treasury approves");
  const REDEEM_BIG = 2_000_000; // S$20,000
  const walletBefore = await read("balanceOf", [walletA.address]);
  const bigRedeem = (await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: REDEEM_BIG, permit: await signPermitFor(walletA, REDEEM_BIG) } })).json.redemption;
  check("one approval required above S$10,000", bigRedeem.requiredApprovals === 1);
  await waitForEvent("redeem.awaiting_approval", (d) => d.redemption.id === bigRedeem.id);
  check("the coins are already held by the minter address, not burned", (await read("balanceOf", [config.roles.minter])) === units(REDEEM_BIG) && (await read("balanceOf", [walletA.address])) === walletBefore - units(REDEEM_BIG));
  const heldState = await getState();
  const held = heldState.ledger.accounts.find((a) => a.code === "2050");
  check("the ledger shows them as held, and the books still balance", held && held.balanceCents === REDEEM_BIG && heldState.recon.status === "balanced", JSON.stringify(heldState.recon));
  const r2Token = new URL(bigRedeem.trackingUrl).searchParams.get("t");
  const r2Waiting = await issuer("GET", flowPath(bigRedeem.id, r2Token));
  check("FlowView while waiting: collect done, approval waiting for treasury, burn pending",
    stepOf(r2Waiting, "collect").state === "done" && stepOf(r2Waiting, "approval").state === "waiting" && /treasury/i.test(stepOf(r2Waiting, "approval").waitingFor) && stepOf(r2Waiting, "burn").state === "pending");
  check("GET /api/approvals lists the redemption", (await issuer("GET", "/api/approvals", { headers: bearer("compliance") })).redemptions.some((r) => r.id === bigRedeem.id));
  const complianceTry = await call(ISSUER, "POST", `/api/redemptions/${bigRedeem.id}/approve`, { body: {}, headers: bearer("compliance") });
  check("only the treasury officer may approve a redemption", complianceTry.status === 403, complianceTry.text);
  const treasuryOk = await call(ISSUER, "POST", `/api/redemptions/${bigRedeem.id}/approve`, { body: {}, headers: bearer("treasury") });
  check("treasury approves", treasuryOk.status === 200 && treasuryOk.json.redemption.status === "approved" && treasuryOk.json.redemption.approvals[0].approverLabel === `Treasury officer (${STAFF.treasury.displayName})`, treasuryOk.text);
  const r2Done = await waitForEvent("redeem.completed", (d) => d.redemption.id === bigRedeem.id);
  check("burned and paid out after the approval", r2Done.data.redemption.burnTxHash && r2Done.data.redemption.bankTxnId && (await read("balanceOf", [config.roles.minter])) === 0n);
  const r2Flow = await issuer("GET", flowPath(bigRedeem.id, r2Token));
  check("FlowView: every step done, approval by the treasury officer", r2Flow.steps.every((s) => s.state === "done") && stepOf(r2Flow, "approval").actor.kind === "officer");

  /* 21 */
  section("21. Rejection returns the held coins");
  const REDEEM_REJECT = 1_500_000; // S$15,000
  const beforeRejectBalance = await read("balanceOf", [walletA.address]);
  const supplyBeforeReject = await read("totalSupply");
  const r3 = (await v1(keyA, "POST", "/redemptions", { body: { walletAddress: walletA.address, amountCents: REDEEM_REJECT, permit: await signPermitFor(walletA, REDEEM_REJECT) } })).json.redemption;
  await waitForEvent("redeem.awaiting_approval", (d) => d.redemption.id === r3.id);
  check("coins held while waiting", (await read("balanceOf", [walletA.address])) === beforeRejectBalance - units(REDEEM_REJECT));
  const rejectR3 = await call(ISSUER, "POST", `/api/redemptions/${r3.id}/reject`, { body: { reason: "Payout account under review" }, headers: bearer("treasury") });
  check("treasury rejects: coins sent back before the answer", rejectR3.status === 200 && rejectR3.json.redemption.status === "rejected" && /^0x[0-9a-f]{64}$/.test(rejectR3.json.redemption.returnTxHash) && rejectR3.json.redemption.failureReason.includes("Payout account under review"), rejectR3.text);
  const rejectEvent = await waitForEvent("redeem.rejected", (d) => d.redemption.id === r3.id);
  const returnReceipt = await chain.getTransactionReceipt({ hash: rejectEvent.data.returnTxHash });
  check("the return is a real transaction from the minter key", returnReceipt.status === "success" && returnReceipt.from.toLowerCase() === config.roles.minter.toLowerCase());
  check("on-chain: the wallet has its coins back, the minter holds none, supply unchanged", (await read("balanceOf", [walletA.address])) === beforeRejectBalance && (await read("balanceOf", [config.roles.minter])) === 0n && (await read("totalSupply")) === supplyBeforeReject);
  const afterReturn = await getState();
  check("the ledger reflects the return: nothing held, books balanced", afterReturn.ledger.accounts.find((a) => a.code === "2050").balanceCents === 0 && afterReturn.recon.status === "balanced");
  const r3Flow = await issuer("GET", flowPath(r3.id, new URL(r3.trackingUrl).searchParams.get("t")));
  check("FlowView: rejected at approval with the return named; burn, payout and settle skipped",
    r3Flow.status === "rejected" && stepOf(r3Flow, "approval").state === "failed" && /sent back/.test(stepOf(r3Flow, "approval").detail) && stepOf(r3Flow, "approval").refs.some((r) => r.value === rejectEvent.data.returnTxHash) && ["burn", "payout", "settled"].every((k) => stepOf(r3Flow, k).state === "skipped"),
    JSON.stringify(r3Flow.steps.map((s) => [s.key, s.state])));
  await waitForWebhook("redemption.rejected", (p) => p.data.redemption.id === r3.id);
  check("webhook redemption.rejected delivered", true);

  /* 22 */
  section("22. Partners are isolated; keys rotate");
  const bReadsA = await v1(keyB, "GET", `/mints/${m1.id}`);
  const bReadsR = await v1(keyB, "GET", `/redemptions/${r1.id}`);
  check("partner B cannot read partner A's mint or redemption (404)", bReadsA.status === 404 && bReadsR.status === 404, `${bReadsA.text} ${bReadsR.text}`);
  check("partner B's lists are empty", (await v1(keyB, "GET", "/mints")).json.mints.length === 0 && (await v1(keyB, "GET", "/redemptions")).json.redemptions.length === 0);
  const aIds = new Set([m1.id, bigIntent.id, r1.id, bigRedeem.id, r3.id]);
  check("partner A's event stream carries its own flows and no chain.block", ["mint.completed", "redeem.completed", "redeem.rejected", "api.request"].every((t) => eventsA.some((e) => e.type === t)) && eventsA.every((e) => e.type !== "chain.block") && !eventsA.some((e) => e.flowId && !aIds.has(e.flowId) && e.flowId !== expiring?.id));
  check("partner B's event stream saw none of partner A's events", eventsB.length > 0 && !eventsB.some((e) => aIds.has(e.flowId)) && eventsB.every((e) => e.type !== "chain.block"));
  const balances = (await v1(keyA, "GET", "/balances")).json.wallets;
  check("GET /v1/balances matches the chain", balances.length === 3 && BigInt(balances.find((w) => w.address === walletA.address).balanceCents) * UNITS_PER_CENT === (await read("balanceOf", [walletA.address])));
  const rotated = await call(ISSUER, "POST", `/api/partners/${B.partner.id}/api-keys`, { headers: adminHeaders() });
  const oldKey = await v1(keyB, "GET", "/partner");
  const newKey = await v1({ authorization: `Bearer ${rotated.json.apiKey}` }, "GET", "/partner");
  check("rotating a key: the new one works, the old one stops", rotated.status === 201 && rotated.json.apiKey.startsWith(rotated.json.prefix) && oldKey.status === 401 && newKey.status === 200);
  const removed = await call(ISSUER, "POST", `/api/partners/${B.partner.id}/archive`, { headers: adminHeaders() });
  const removedKey = await v1({ authorization: `Bearer ${rotated.json.apiKey}` }, "GET", "/partner");
  const listedB = (await call(ISSUER, "GET", "/api/partners", { headers: adminHeaders() })).json.partners.find((p) => p.id === B.partner.id);
  check("removing a partner: its key stops, the console still lists it as removed", removed.status === 200 && Boolean(removed.json.partner.archivedAt) && removedKey.status === 401 && Boolean(listedB?.archivedAt));
  const restored = await call(ISSUER, "POST", `/api/partners/${B.partner.id}/restore`, { headers: adminHeaders() });
  const restoredOld = await v1({ authorization: `Bearer ${rotated.json.apiKey}` }, "GET", "/partner");
  const fresh = await call(ISSUER, "POST", `/api/partners/${B.partner.id}/api-keys`, { headers: adminHeaders() });
  const freshKey = await v1({ authorization: `Bearer ${fresh.json.apiKey}` }, "GET", "/partner");
  check("restoring a partner: the old key stays dead, a new one works", restored.status === 200 && restored.json.partner.archivedAt === null && restoredOld.status === 401 && freshKey.status === 200);
  const notAdmin = await call(ISSUER, "POST", `/api/partners/${B.partner.id}/archive`);
  check("removing a partner needs the admin", notAdmin.status === 401 || notAdmin.status === 403, notAdmin.text);
  const delHook = await v1(keyA, "DELETE", `/webhook-endpoints/${endpoint.json.endpoint.id}`);
  check("a webhook endpoint can be deleted", delHook.status === 200 && delHook.json.ok === true && (await v1(keyA, "GET", "/webhook-endpoints")).json.endpoints.length === 0);

  /* 23 */
  section("23. API reference");
  const openapi = await issuer("GET", "/v1/openapi.json");
  const expectedPaths = {
    "/v1/partner": ["get"], "/v1/wallets": ["get", "post"], "/v1/mints": ["get", "post"], "/v1/mints/{id}": ["get"],
    "/v1/redemptions": ["get", "post"], "/v1/redemptions/{id}": ["get"], "/v1/balances": ["get"],
    "/v1/webhook-endpoints": ["get", "post"], "/v1/webhook-endpoints/{id}": ["delete"], "/v1/webhook-deliveries": ["get"],
    "/v1/requests": ["get"], "/v1/events/stream": ["get"], "/v1/config": ["get"], "/v1/openapi.json": ["get"], "/v1/docs": ["get"],
    "/v1/flows/{id}": ["get"], "/v1/flows/{id}/stream": ["get"],
  };
  const missing = Object.entries(expectedPaths).flatMap(([p, methods]) => methods.filter((m) => !openapi.paths?.[p]?.[m]).map((m) => `${m} ${p}`));
  check("OpenAPI 3.1 document lists every /v1 path", openapi.openapi.startsWith("3.1") && missing.length === 0, missing.join(", "));
  check("every POST documents its body with an example, every route its responses", Object.values(openapi.paths).every((ops) => Object.entries(ops).every(([m, op]) => op.responses && (m !== "post" || op.requestBody?.content["application/json"].example !== undefined))) && ["MintView", "FlowView", "PublicConfig", "WebhookPayload"].every((s) => openapi.components.schemas[s]));
  const docsPage = await call(ISSUER, "GET", "/v1/docs");
  check("readable reference served at /v1/docs", docsPage.status === 200 && docsPage.headers.get("content-type").startsWith("text/html") && docsPage.text.includes("/v1/mints") && docsPage.text.includes("x-vanda-signature"));

  /* 24 */
  section("24. Final position");
  const endState = await getState();
  check("reconciliation balanced at the end", endState.recon.status === "balanced" && endState.recon.pendingMintCents === 0 && endState.recon.pendingPayoutCents === 0, JSON.stringify(endState.recon));
  check("nothing left held for redemption, nothing unallocated", endState.ledger.accounts.find((a) => a.code === "2050").balanceCents === 0 && endState.ledger.accounts.find((a) => a.code === "2900").balanceCents === 0);
  check("ledger tokens outstanding = on-chain supply, ledger cash = bank", endState.ledger.accounts.find((a) => a.code === "2000").balanceCents === Number((await read("totalSupply")) / UNITS_PER_CENT) && endState.ledger.accounts.find((a) => a.code === "1000").balanceCents === endState.bank.trustBalanceCents);
  check("the bank's own books still sum to zero", (await bank("GET", "/health")).sumOfAllBalancesCents === 0);

  clearInterval(blockPoller);
  for (const s of [stream, streamA, streamB, flowStream]) s.close();
  receiver.close();
  console.log(`\nFinal position: supply ${sgd(endState.token.totalSupplyCents)}, bank reserve ${sgd(endState.bank.trustBalanceCents)}, reconciliation ${endState.recon.status} at block ${endState.recon.blockNumber}.`);
  console.log(`Ran in ${((Date.now() - startedAt) / 1000).toFixed(1)}s against ${ISSUER}, ${BANK} and chain ${config.chain.id} (${config.chain.name}, ${config.chain.confirmations} confirmation(s)) at ${config.chain.rpcUrl}; presenter mode ${PRESENTER ? "on" : "off"}.`);
}

main()
  .catch((error) => {
    if (!String(error.message).startsWith("check failed")) {
      failed++;
      console.error(`\nERROR: ${error.message}`);
    }
  })
  .finally(() => {
    console.log(`\n${passed} checks passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}.`);
    process.exit(failed === 0 ? 0 : 1);
  });
