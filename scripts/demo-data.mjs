/**
 * Demo data: a demo partner with real history, so every screen has something to show.
 *
 * Tidewell Payments Pte. Ltd., a made-up cross-border payments firm, is created by the admin, registers a wallet, and runs four flows through the
 * same public APIs a partner's own system would call. Nothing is written to a database directly:
 *
 *   1. mint S$1,000    completes, approved by the written policy (no officer)
 *   2. mint S$5,000    completes, approved by the treasury officer, signed in as themselves
 *   3. redeem S$500    completes: the coins are destroyed and the cash is paid back
 *   4. mint S$50,000   paid and left waiting for two officers: an item in the Approvals queue
 *
 * The officers sign in through the presenter kit (the issuer's PRESENTER_CODE), and the partner's
 * credentials are saved there, so a presenter's browser signs in as the partner in one click.
 *
 * Used by the running "npm run demo" (scripts/dev.mjs) for its control port, which serves the web app's
 * "Start with demo data" and the partner portal's one-click sign-in, and by "npm run seed", which can
 * also load a hosted copy.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// viem is installed for the issuer service; the root package deliberately has no dependencies of its own.
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
const { createPublicClient, http: viemHttp, parseAbi } = require("viem");
const { generatePrivateKey, privateKeyToAccount } = require("viem/accounts");

export const DEMO_PARTNER_NAME = "Tidewell Payments Pte. Ltd.";
const NONCES_ABI = parseAbi(["function nonces(address) view returns (uint256)"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(base, method, pathname, { body, headers } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${pathname}: ${json?.message ?? `HTTP ${response.status}`}`);
  return json;
}

/** Polls until `check` returns something truthy; the error names what never happened. */
async function until(what, check, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(400);
  }
}

/**
 * Whether the demo partner recorded earlier still works, so asking twice signs in instead of
 * creating a second one. False after a reset, which empties the issuer.
 */
export async function demoPartnerStillThere(issuerUrl, demoPartner) {
  if (!demoPartner?.apiKey) return false;
  try {
    await call(issuerUrl, "GET", "/v1/partner", { headers: { authorization: `Bearer ${demoPartner.apiKey}` } });
    return true;
  } catch {
    return false;
  }
}

/** The demo partner saved in the issuer's presenter kit, or null when there is none that still works. */
export async function savedDemoPartner(issuerUrl, presenterCode) {
  const kit = await call(issuerUrl, "GET", "/api/presenter/kit", { headers: { "x-presenter-code": presenterCode } });
  return kit.partner;
}

/**
 * Creates the demo partner and its history, and saves it in the issuer's presenter kit. Returns what
 * a browser needs to act as that partner at once: the API key, the bank login and the wallet's
 * private key. These are test credentials for a sandbox.
 */
export async function loadDemoData({ issuerUrl, presenterCode, say = () => {} }) {
  const presenter = { "x-presenter-code": presenterCode };
  const { logins } = await call(issuerUrl, "GET", "/api/presenter/kit", { headers: presenter });
  const signIn = async (role) => {
    const user = logins.find((u) => u.roles.includes(role));
    if (!user) throw new Error(`The issuer has no staff login with the ${role} role.`);
    const session = await call(issuerUrl, "POST", "/api/presenter/login", { headers: presenter, body: { username: user.username } });
    return { authorization: `Bearer ${session.token}` };
  };

  const config = await call(issuerUrl, "GET", "/v1/config");
  const health = await call(issuerUrl, "GET", "/health");
  if (!health.sanctionsLoaded) throw new Error("The sanctions list is not loaded yet, so no wallet can be screened. Try again in a moment.");

  /* The partner, created by the admin as an invitation would be. */
  const admin = await signIn("admin");
  const { partner, apiKey, bank } = await call(issuerUrl, "POST", "/api/partners", { headers: admin, body: { name: DEMO_PARTNER_NAME, country: "SG" } });
  await call(issuerUrl, "POST", "/api/auth/logout", { headers: admin }).catch(() => {});
  say(`demo data: partner ${partner.name} (${partner.id})`);

  const key = { authorization: `Bearer ${apiKey}` };
  const v1 = (method, pathname, body) => call(issuerUrl, method, `/v1${pathname}`, { headers: key, body });
  const bankCall = (method, pathname, body) => call(bank.baseUrl, method, pathname, { headers: { "x-account-secret": bank.accountSecret }, body });

  /* A wallet, screened against the sanctions list. */
  const privateKey = generatePrivateKey();
  const owner = privateKeyToAccount(privateKey);
  const { wallet } = await v1("POST", "/wallets", { address: owner.address, label: "Treasury wallet" });
  if (wallet.status !== "active") throw new Error(`The demo wallet was not cleared: ${wallet.status}.`);

  // Test money in the partner's own bank account, enough for every payment below.
  await bankCall("POST", `/accounts/${bank.accountId}/sandbox-fund`, { amountCents: 60_000_00 });

  /** Asks for coins and pays for them by bank transfer, quoting the reference, as a partner would. */
  const payForCoins = async (amountCents) => {
    const { mint } = await v1("POST", "/mints", { amountCents, walletAddress: owner.address });
    const d = mint.depositInstructions;
    await bankCall("POST", "/transfers", { fromAccountId: bank.accountId, toVirtualAccountNumber: d.virtualAccountNumber, amountCents: d.amountCents, reference: d.reference });
    return mint.id;
  };
  const mintReaches = (id, statuses) =>
    until(`mint ${id} to reach ${statuses.join(" or ")}`, async () => {
      const { mint } = await v1("GET", `/mints/${id}`);
      if (mint.status === "failed" || mint.status === "rejected") throw new Error(`Mint ${id} ${mint.status}: ${mint.failureReason ?? ""}`);
      return statuses.includes(mint.status) ? mint : null;
    });

  /* 1. Small enough for the written policy: no officer. */
  const first = await payForCoins(1_000_00);
  await mintReaches(first, ["completed"]);
  say("demo data: S$1,000 issued, approved by the written policy");

  /* 2. One officer: the treasury officer signs in and approves as themselves. */
  const second = await payForCoins(5_000_00);
  await mintReaches(second, ["awaiting_approval"]);
  const treasury = await signIn("treasury");
  await call(issuerUrl, "POST", `/api/mint-requests/${second}/approve`, { headers: treasury, body: {} });
  await call(issuerUrl, "POST", "/api/auth/logout", { headers: treasury }).catch(() => {});
  await mintReaches(second, ["completed"]);
  say("demo data: S$5,000 issued, approved by the treasury officer");

  /* 3. Cash back: the wallet signs a permit for the issuer to take the coins. */
  const chain = createPublicClient({ transport: viemHttp(config.chain.rpcUrl) });
  const nonce = await chain.readContract({ address: config.token.address, abi: NONCES_ABI, functionName: "nonces", args: [owner.address] });
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const redeemCents = 500_00;
  const signature = await owner.signTypedData({
    domain: { name: config.token.name, version: "1", chainId: config.chain.id, verifyingContract: config.token.address },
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
    message: { owner: owner.address, spender: config.permitSpender, value: BigInt(redeemCents) * 10n ** BigInt(config.token.decimals - 2), nonce, deadline: BigInt(deadline) },
  });
  const permit = { deadline, r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}`, v: Number.parseInt(signature.slice(130, 132), 16) };
  const { redemption } = await v1("POST", "/redemptions", { walletAddress: owner.address, amountCents: redeemCents, permit });
  await until(`redemption ${redemption.id} to complete`, async () => {
    const { redemption: r } = await v1("GET", `/redemptions/${redemption.id}`);
    if (r.status === "failed" || r.status === "rejected") throw new Error(`Redemption ${r.id} ${r.status}: ${r.failureReason ?? ""}`);
    return r.status === "completed";
  });
  say("demo data: S$500 redeemed and paid back");

  /* 4. Above the dual threshold: paid, and left for two officers to approve. */
  const fourth = await payForCoins(50_000_00);
  await mintReaches(fourth, ["awaiting_approval"]);
  say("demo data: S$50,000 paid and waiting for two officers");

  const demoPartner = {
    partnerId: partner.id,
    name: partner.name,
    apiKey,
    bankBaseUrl: bank.baseUrl,
    bankAccountId: bank.accountId,
    bankSecret: bank.accountSecret,
    wallet: { address: owner.address, privateKey, createdAt: new Date().toISOString() },
    loadedAt: new Date().toISOString(),
  };
  await call(issuerUrl, "POST", "/api/presenter/partner", { headers: presenter, body: demoPartner });
  return demoPartner;
}
