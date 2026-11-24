#!/usr/bin/env node
/**
 * One command for the whole demo stack:
 *
 *   wipe local data -> Hardhat node -> deploy -> sandbox bank -> issuer -> web app (if installed)
 *
 * Secrets (bank API key, webhook secret, tracking secret, presenter tokens, staff passwords) are
 * generated fresh on every run, passed to the processes by environment, and written to
 * .demo-env.json (mode 0600) for scripts/e2e.mjs and scripts/partner-create.mjs.
 *
 * Modes:
 *   npm run demo            local devnet (chain 31337, a block every 2 s), presenter mode ON so the
 *                           guided demo works without logins; staff logins are printed as well.
 *   npm run rehearse        a stand-in for a public chain, still on this machine: chain id 31338,
 *                           200 ms blocks, 2 confirmations per step, six freshly generated role keys
 *                           (funded from the node's faucet account by real transfers), hosted-style
 *                           settings (presenter mode off, staff logins required, CORS limited).
 *   CHAIN_ID=... RPC_URL=... npm run demo
 *                           an existing chain, with one private key per role in the environment
 *                           (ADMIN_PRIVATE_KEY, MASTER_MINTER_PRIVATE_KEY, MINTER_PRIVATE_KEY,
 *                           PAUSER_PRIVATE_KEY, COMPLIANCE_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY).
 *                           Set REDEPLOY=1 to deploy a new contract there.
 *
 * Any other variable set in the environment (MINT_INTENT_TTL_SECONDS, AUTO_APPROVE_MAX_CENTS, ...)
 * reaches the services unchanged. ISSUER_RPC_URL points only the issuer at a different RPC URL.
 *
 * Reset, while it runs (local chain only): POST http://127.0.0.1:4900/reset with this run's
 * x-reset-token, which is what the web app's Reset button and "npm run reset" do; with
 * { "demoData": true } it then loads demo data (scripts/demo-data.mjs), as "npm run seed" does alone. The issuer, the
 * bank and the chain are stopped, both databases are wiped, the chain starts empty and the contract
 * is deployed again. The web app keeps running and every secret, token and staff login stays the
 * same, so open pages, the e2e and partner:create carry on against the clean stack.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { demoPartnerStillThere, loadDemoData, savedDemoPartner } from "./demo-data.mjs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = (...parts) => path.join(root, ...parts);

const LOCAL_CHAIN_ID = 31337;
const REHEARSAL_CHAIN_ID = 31338;
const rehearse = process.argv.includes("--rehearse") || process.env.REHEARSE === "1";
const chainId = rehearse ? REHEARSAL_CHAIN_ID : Number(process.env.CHAIN_ID ?? LOCAL_CHAIN_ID);
const isLocal = chainId === LOCAL_CHAIN_ID;
/** We run the node ourselves for the local devnet and for the rehearsal. */
const ownNode = isLocal || rehearse;
const PORTS = { rpc: 8545, issuer: 4000, bank: 4100, web: 5173, control: 4900 };
const rpcUrl = ownNode ? `http://127.0.0.1:${PORTS.rpc}` : process.env.RPC_URL;
const issuerUrl = `http://localhost:${PORTS.issuer}`;
const bankUrl = `http://localhost:${PORTS.bank}`;
const webUrl = `http://localhost:${PORTS.web}`;
const controlUrl = `http://127.0.0.1:${PORTS.control}`;
const presenterMode = !rehearse;
const verbose = process.env.VERBOSE === "1";

/* ───────────── Output ───────────── */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const COLORS = { dev: 37, chain: 33, deploy: 35, bank: 36, issuer: 32, web: 34 };
function tag(name) {
  const label = `[${name}]`.padEnd(9);
  return useColor ? `\u001b[${COLORS[name] ?? 37}m${label}\u001b[0m` : label;
}
function say(name, line) {
  process.stdout.write(`${tag(name)} ${line}\n`);
}

// The Hardhat node prints one line per JSON-RPC call, with indented detail underneath, plus a line
// for every empty block. Polling reads would drown everything else, so by default only mined
// blocks that contain transactions are shown (VERBOSE=1 shows it all).
const ANSI = /\u001b\[[0-9;]*m/g;
function chainLogFilter() {
  let dropping = false;
  return (line) => {
    const plain = line.replace(ANSI, "");
    if (/^\s/.test(plain)) return dropping; // indented detail follows the line it belongs to
    dropping =
      /^(eth_|net_|web3_|evm_|hardhat_|debug_)/.test(plain) ||
      /^Mined empty block/.test(plain) ||
      /^(Accounts$|=+$|Account #\d+|Private Key:|WARNING: These accounts|Any funds sent to them)/.test(plain);
    return dropping;
  };
}

function pipeLines(stream, name, filter) {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      if (filter && !verbose && filter(line)) continue;
      say(name, line.replace(/\s+$/, ""));
    }
  });
  stream.on("end", () => {
    if (buffered.trim()) say(name, buffered);
  });
}

/* ───────────── Child processes ───────────── */

const children = new Map();
let shuttingDown = false;
/** Children being stopped on purpose (a reset): their exit is expected, not a crash. */
const stopping = new Set();

function start(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group, so the whole tree can be stopped
  });
  pipeLines(child.stdout, name, options.filter);
  pipeLines(child.stderr, name, options.filter);
  children.set(name, child);
  child.on("exit", (code, signal) => {
    children.delete(name);
    if (shuttingDown || options.oneShot || stopping.has(name)) return;
    say("dev", `${name} exited unexpectedly (${signal ?? `code ${code}`}); stopping everything.`);
    void shutdown(1);
  });
  child.on("error", (error) => {
    say("dev", `could not start ${name}: ${error.message}`);
    void shutdown(1);
  });
  return child;
}

function runToCompletion(name, command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = start(name, command, args, { ...options, oneShot: true });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} failed with exit code ${code}`))));
  });
}

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

/** Stops one child and waits until it has really gone. */
async function stop(name) {
  const child = children.get(name);
  if (!child) return;
  stopping.add(name);
  killGroup(child, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (children.has(name) && Date.now() < deadline) await sleep(100);
  if (children.has(name)) killGroup(child, "SIGKILL");
  while (children.has(name)) await sleep(50);
  stopping.delete(name);
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const running = [...children.values()];
  for (const child of running) killGroup(child, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (children.size > 0 && Date.now() < deadline) await sleep(100);
  for (const child of children.values()) killGroup(child, "SIGKILL");
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    say("dev", `${signal} received, stopping all processes ...`);
    void shutdown(0);
  });
}
process.on("exit", () => {
  for (const child of children.values()) killGroup(child, "SIGKILL");
});

/* ───────────── Helpers ───────────── */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portInUse(port) {
  const probe = (host) =>
    new Promise((resolve) => {
      const socket = net.connect({ port, host });
      socket.setTimeout(500);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
  return Promise.all([probe("127.0.0.1"), probe("::1")]).then((results) => results.some(Boolean));
}

async function waitFor(description, check, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("stopped");
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? ` (${lastError})` : ""}`);
}

async function rpc(method, params = []) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(3000),
  });
  const json = await response.json();
  if (json.error) throw new Error(json.error.message);
  return json.result;
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const secret = (bytes = 24) => crypto.randomBytes(bytes).toString("hex");
const password = () => crypto.randomBytes(15).toString("base64url"); // 20 characters
const bin = (pkg, name) => at(pkg, "node_modules", ".bin", name);

/* ───────────── Rehearsal: role keys of our own, funded by real transfers ───────────── */

const ROLE_ENV = {
  admin: "ADMIN_PRIVATE_KEY",
  masterMinter: "MASTER_MINTER_PRIVATE_KEY",
  minter: "MINTER_PRIVATE_KEY",
  pauser: "PAUSER_PRIVATE_KEY",
  compliance: "COMPLIANCE_PRIVATE_KEY",
  attestor: "ATTESTOR_PRIVATE_KEY",
};

/**
 * Six fresh keys in .env.rehearsal (0600; the chain is new every run, so are the keys), each sent
 * 10 test ETH from the node's first account in an ordinary signed transfer, as a faucet would.
 */
async function rehearsalKeys() {
  const require = createRequire(at("services", "issuer", "package.json"));
  const { createWalletClient, createPublicClient, defineChain, http, parseEther } = require("viem");
  const { generatePrivateKey, privateKeyToAccount, mnemonicToAccount } = require("viem/accounts");
  const keys = Object.fromEntries(Object.values(ROLE_ENV).map((name) => [name, generatePrivateKey()]));
  const file = at(".env.rehearsal");
  fs.writeFileSync(
    file,
    `# Written by "npm run rehearse" for the local stand-in chain ${REHEARSAL_CHAIN_ID}. Worthless anywhere else.\n` +
      Object.entries(keys).map(([k, v]) => `${k}=${v}`).join("\n") +
      "\n",
    { mode: 0o600 },
  );
  fs.chmodSync(file, 0o600);

  const chain = defineChain({ id: REHEARSAL_CHAIN_ID, name: "rehearsal", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const faucet = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 0 });
  const wallet = createWalletClient({ account: faucet, chain, transport: http(rpcUrl) });
  const client = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 100 });
  for (const [name, key] of Object.entries(keys)) {
    const to = privateKeyToAccount(key).address;
    const hash = await wallet.sendTransaction({ to, value: parseEther("10") });
    await client.waitForTransactionReceipt({ hash });
    say("dev", `funded ${name.replace("_PRIVATE_KEY", "").toLowerCase()} key ${to} with 10 test ETH (tx ${hash.slice(0, 12)}…)`);
  }
  return keys;
}

/* ───────────── The half that holds the data: chain, contract, bank, issuer ───────────── */

const deploymentFile = at("contracts", "deployments", `${chainId}.json`);
/** Stopped in this order on a reset: whatever depends on another goes first. */
const BACKEND = ["issuer", "bank", "chain"];

/**
 * Starts the chain and its contract, the sandbox bank and the issuer. Run once at startup and again
 * by every reset. The secrets and logins are handed in, never made here, so a reset leaves every
 * token, login and the running web app valid.
 */
async function bootBackend({ secrets, staffUsers, fresh }) {
  // A fresh contract starts with zero supply, so the bank and the issuer must start from empty books too.
  // Only the databases are wiped; the downloaded sanctions list (data/sanctions) is kept between runs.
  if (fresh) {
    for (const dir of [at("services", "bank", "data", "pg"), at("services", "issuer", "data", "pg")]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (ownNode) fs.rmSync(deploymentFile, { force: true });
    say("dev", "local databases wiped (fresh contract, fresh books)");
  } else {
    say("dev", `keeping existing deployment and databases for chain ${chainId} (set REDEPLOY=1 to start over)`);
  }

  /* 1. Chain */
  if (ownNode) {
    start("chain", bin("contracts", "hardhat"), ["node", "--hostname", "127.0.0.1", "--port", String(PORTS.rpc)], {
      cwd: at("contracts"),
      env: {
        HARDHAT_INTERVAL_MINING: "1",
        ...(rehearse ? { HARDHAT_CHAIN_ID: String(REHEARSAL_CHAIN_ID), HARDHAT_BLOCK_TIME_MS: "200" } : {}),
      },
      filter: chainLogFilter(),
    });
    await waitFor("the Hardhat node", async () => Number(await rpc("eth_chainId")) === chainId);
    say("dev", `Hardhat node up at ${rpcUrl} (chain ${chainId}, one block every ${rehearse ? "200 milliseconds" : "2 seconds"})`);
  } else {
    const reported = Number(await rpc("eth_chainId"));
    if (reported !== chainId) throw new Error(`RPC_URL is chain ${reported}, but CHAIN_ID says ${chainId}.`);
    say("dev", `using chain ${chainId} at ${rpcUrl}`);
  }

  /* 2. Keys and contract */
  const roleKeys = rehearse ? await rehearsalKeys() : {};
  const chainEnv = rehearse
    ? {
        CHAIN_ID: String(chainId),
        RPC_URL: rpcUrl,
        CHAIN_NAME: `Rehearsal chain ${REHEARSAL_CHAIN_ID} (local stand-in for a public L2)`,
        BLOCK_TIME_SECONDS: "0.2",
        CONFIRMATIONS: "2",
        CHAIN_POLL_MS: "500",
        LOG_CHUNK_BLOCKS: process.env.LOG_CHUNK_BLOCKS ?? "50",
        ...roleKeys,
      }
    : {};
  if (fresh) {
    await runToCompletion("deploy", bin("contracts", "hardhat"), ["run", "scripts/deploy.ts", "--network", isLocal ? "localhost" : "target"], {
      cwd: at("contracts"),
      env: chainEnv,
    });
  }
  const deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
  say("dev", `${deployment.token.symbol} contract at ${deployment.address} (block ${deployment.deploymentBlock})`);

  const modeEnv = rehearse
    ? { HOSTED: "1", HOST: "localhost", CORS_ORIGINS: webUrl, DEMO_PRESENTER_MODE: "0" }
    : { DEMO_PRESENTER_MODE: "1" };

  /* 3. Sandbox bank */
  start("bank", bin("services/bank", "tsx"), ["src/server.ts"], {
    cwd: at("services", "bank"),
    env: {
      ...modeEnv,
      PORT: String(PORTS.bank),
      BANK_API_KEY: secrets.bankApiKey,
      BANK_WEBHOOK_SECRET: secrets.bankWebhookSecret,
      DATABASE_URL: process.env.BANK_DATABASE_URL ?? process.env.DATABASE_URL ?? "",
    },
  });
  await waitFor("the sandbox bank", async () => (await getJson(`${bankUrl}/health`)).ok === true);

  /* 4. Issuer */
  start("issuer", bin("services/issuer", "tsx"), ["src/server.ts"], {
    cwd: at("services", "issuer"),
    env: {
      ...modeEnv,
      ...chainEnv,
      PORT: String(PORTS.issuer),
      CHAIN_ID: String(chainId),
      // ISSUER_RPC_URL lets the issuer reach the node through something else (e.g. a rate-limiting
      // proxy, to rehearse a provider's limits) while the browser keeps the direct URL.
      RPC_URL: process.env.ISSUER_RPC_URL ?? rpcUrl,
      PUBLIC_RPC_URL: process.env.PUBLIC_RPC_URL ?? rpcUrl,
      BANK_URL: bankUrl,
      PUBLIC_BANK_URL: bankUrl,
      PUBLIC_WEB_URL: webUrl,
      PUBLIC_ISSUER_URL: issuerUrl,
      BANK_API_KEY: secrets.bankApiKey,
      BANK_WEBHOOK_SECRET: secrets.bankWebhookSecret,
      TRACKING_SECRET: secrets.trackingSecret,
      STAFF_USERS: JSON.stringify(staffUsers),
      // One secret that signs in as any of them: the web app's one-click sign-in (presenter kit).
      PRESENTER_CODE: secrets.presenterCode,
      APPROVER_TOKENS: JSON.stringify(secrets.approverTokens),
      ADMIN_TOKEN: secrets.adminToken ?? "",
      // The demo's and the e2e's webhook receivers run on this machine.
      ALLOW_PRIVATE_WEBHOOKS: process.env.ALLOW_PRIVATE_WEBHOOKS ?? "1",
      DATABASE_URL: process.env.ISSUER_DATABASE_URL ?? process.env.DATABASE_URL ?? "",
    },
  });
  await waitFor("the issuer", async () => (await getJson(`${issuerUrl}/health`)).ok === true, 90_000);
  try {
    await waitFor("the OFAC sanctions list", async () => (await getJson(`${issuerUrl}/health`)).sanctionsLoaded === true, 150_000);
  } catch {
    say("dev", "WARNING: the sanctions list is not loaded. Onboarding and minting are refused until it is (the issuer keeps retrying).");
  }
}

/* ───────────── Reset and demo data ───────────── */

/** What the control port is doing right now: one thing at a time. */
let busy = null; // "reset" | "seed" | null

function saveDemoEnv(run) {
  fs.writeFileSync(at(".demo-env.json"), JSON.stringify(run.demoEnv, null, 2) + "\n", { mode: 0o600 });
}

/**
 * Empties the running demo: every customer, partner, payment, coin and ledger line goes, and the
 * contract is deployed again on an empty chain. Logins and tokens stay as they are.
 */
async function resetData(run) {
  const began = Date.now();
  say("dev", "");
  say("dev", "Reset requested: stopping the issuer, the bank and the chain ...");
  for (const name of BACKEND) await stop(name);
  // A restarted server must find its port free, or it would fail and take the whole stack down.
  for (const port of [PORTS.issuer, PORTS.bank, ...(ownNode ? [PORTS.rpc] : [])]) {
    await waitFor(`port ${port} to be released`, async () => !(await portInUse(port)), 15_000);
  }
  await bootBackend({ ...run, fresh: true });
  run.demoEnv.resetAt = new Date().toISOString();
  run.demoEnv.demoPartner = null; // it lived in the books that were just emptied
  saveDemoEnv(run);
  say("dev", `Reset done in ${((Date.now() - began) / 1000).toFixed(1)} s: empty books, a fresh contract, the same logins.`);
  say("dev", "");
}

/**
 * The demo partner and its history (scripts/demo-data.mjs). Asked for twice, it signs in to the one
 * already there instead of making another.
 */
/**
 * The demo partner that is there now, or null: the one this run loaded, or one saved in the issuer's
 * presenter kit by "npm run seed -- --issuer", so the two ways of loading never make a second one.
 */
async function currentDemoPartner(run) {
  if (await demoPartnerStillThere(issuerUrl, run.demoEnv.demoPartner)) return run.demoEnv.demoPartner;
  const saved = await savedDemoPartner(issuerUrl, run.secrets.presenterCode).catch(() => null);
  if (saved) {
    run.demoEnv.demoPartner = saved;
    saveDemoEnv(run);
  }
  return saved;
}

async function seedData(run) {
  const existing = await currentDemoPartner(run);
  if (existing) return { partner: existing, created: false };
  const began = Date.now();
  say("dev", "Loading demo data: a demo partner and four real flows ...");
  const partner = await loadDemoData({ issuerUrl, presenterCode: run.secrets.presenterCode, say: (line) => say("dev", line) });
  run.demoEnv.demoPartner = partner;
  saveDemoEnv(run);
  say("dev", `Demo data loaded in ${((Date.now() - began) / 1000).toFixed(1)} s.`);
  return { partner, created: true };
}

function readJson(request) {
  return new Promise((resolve) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/**
 * A small control server on this machine only (127.0.0.1), for the web app's Reset button, its
 * "Use the demo partner", "npm run reset" and "npm run seed". Every request carries this run's token.
 *
 *   POST /reset          { demoData?: true }  empty everything, then optionally load demo data
 *   POST /seed                                load demo data (or return the demo partner already there)
 *   GET  /demo-partner                        the demo partner's credentials, or 404
 *   GET  /status
 */
function startControl(run) {
  const allowed = new Set([webUrl, webUrl.replace("localhost", "127.0.0.1")]);
  const expected = Buffer.from(run.secrets.resetToken);
  const server = http.createServer(async (request, response) => {
    const origin = request.headers.origin;
    const cors = origin && allowed.has(origin)
      ? { "access-control-allow-origin": origin, vary: "origin", "access-control-allow-headers": "x-reset-token, content-type", "access-control-allow-methods": "GET, POST, OPTIONS" }
      : {};
    const send = (status, body) => {
      response.writeHead(status, { ...cors, "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors);
      response.end();
      return;
    }
    if (request.method === "GET" && request.url === "/status") return send(200, { busy, resettable: ownNode });

    const route = `${request.method} ${request.url}`;
    if (!["POST /reset", "POST /seed", "GET /demo-partner"].includes(route)) {
      return send(404, { error: "not_found", message: "Only POST /reset, POST /seed, GET /demo-partner and GET /status live here." });
    }
    const given = Buffer.from(String(request.headers["x-reset-token"] ?? ""));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return send(403, { error: "forbidden", message: "That token does not belong to this run of npm run demo." });
    }
    if (!ownNode) {
      return send(409, {
        error: "not_resettable",
        message: `This stack runs on an external chain (${chainId}); demo data and resets are for a local chain only.`,
      });
    }

    if (route === "GET /demo-partner") {
      const partner = await currentDemoPartner(run);
      return partner
        ? send(200, { partner })
        : send(404, { error: "not_found", message: "No demo data has been loaded since the last reset." });
    }

    if (busy) return send(409, { error: "busy", message: busy === "reset" ? "A reset is already running." : "Demo data is already being loaded." });
    const body = route === "POST /reset" ? await readJson(request) : {};
    busy = route === "POST /reset" ? "reset" : "seed";
    try {
      if (route === "POST /reset") await resetData(run);
      const seeded = route === "POST /seed" || body.demoData === true ? await seedData(run) : null;
      send(200, { ok: true, partner: seeded?.partner ?? null, created: seeded?.created ?? false });
    } catch (error) {
      say("dev", `ERROR during ${busy === "reset" ? "reset" : "demo data"}: ${error.message}`);
      send(500, { error: busy === "reset" ? "reset_failed" : "seed_failed", message: error.message });
    } finally {
      busy = null;
    }
  });
  server.on("error", (error) => say("dev", `the reset control could not start on ${controlUrl}: ${error.message}`));
  server.listen(PORTS.control, "127.0.0.1");
}

/* ───────────── Main ───────────── */

async function main() {
  for (const pkg of ["contracts", "services/bank", "services/issuer"]) {
    if (!fs.existsSync(at(pkg, "node_modules"))) {
      throw new Error(`${pkg} is not installed. Run "npm run setup" first.`);
    }
  }
  if (!ownNode && !rpcUrl) throw new Error(`CHAIN_ID is ${chainId}: RPC_URL must be set too.`);

  const webInstalled = fs.existsSync(at("web", "node_modules"));
  const needed = [
    ...(ownNode ? [["Hardhat node", PORTS.rpc]] : []),
    ["issuer", PORTS.issuer],
    ["sandbox bank", PORTS.bank],
    ["reset control", PORTS.control],
    ...(webInstalled ? [["web app", PORTS.web]] : []),
  ];
  for (const [what, port] of needed) {
    if (await portInUse(port)) throw new Error(`Port ${port} (${what}) is already in use. Stop whatever is listening there and try again.`);
  }

  const freshDeployment = ownNode || process.env.REDEPLOY === "1" || !fs.existsSync(deploymentFile);

  const staffUsers = [
    { username: "treasury", displayName: "Treasury user", roles: ["treasury"], password: password() },
    { username: "compliance", displayName: "Compliance user", roles: ["compliance"], password: password() },
    { username: "admin", displayName: "Admin user", roles: ["admin"], password: password() },
  ];
  const secrets = {
    bankApiKey: secret(),
    bankWebhookSecret: secret(),
    trackingSecret: secret(32),
    approverTokens: presenterMode ? { treasury: secret(), compliance: secret() } : {},
    adminToken: presenterMode ? secret() : null,
    presenterCode: secret(),
    resetToken: secret(),
  };
  const demoEnv = {
    createdAt: new Date().toISOString(),
    mode: rehearse ? "rehearsal" : isLocal ? "local" : "external-chain",
    presenterMode,
    chainId,
    rpcUrl,
    issuerUrl,
    bankUrl,
    webUrl,
    controlUrl,
    ...secrets,
    staffUsers,
  };
  fs.writeFileSync(at(".demo-env.json"), JSON.stringify(demoEnv, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(at(".demo-env.json"), 0o600);
  const run = { secrets, staffUsers, demoEnv };

  await bootBackend({ ...run, fresh: freshDeployment });
  startControl(run);

  /* 5. Web app, when it is there */
  if (webInstalled) {
    start("web", "npm", ["--prefix", "web", "run", "dev", "--", "--port", String(PORTS.web), "--strictPort"], {
      cwd: root,
      env: {
        VITE_ISSUER_URL: issuerUrl,
        VITE_BANK_URL: bankUrl,
        VITE_PRESENTER_MODE: presenterMode ? "1" : "0",
        VITE_APPROVER_TOKENS: JSON.stringify(secrets.approverTokens),
        VITE_ADMIN_TOKEN: secrets.adminToken ?? "",
        // The sign-in page's one-click logins. A rehearsal runs like a hosted copy, where the presenter
        // types the code once (or opens the presenter link below), so the web app is not given it.
        VITE_PRESENTER_CODE: presenterMode ? secrets.presenterCode : "",
        // Only a chain this script runs can be emptied, so only then does the app offer a Reset button.
        VITE_RESET_URL: ownNode ? controlUrl : "",
        VITE_RESET_TOKEN: ownNode ? secrets.resetToken : "",
      },
    });
  }

  say("dev", "");
  say("dev", `Stack is up${rehearse ? " (rehearsal: public-chain settings on a local node)" : ""}.`);
  say("dev", `  Issuer API    ${issuerUrl}   (partner API docs: ${issuerUrl}/v1/docs)`);
  say("dev", `  Sandbox bank  ${bankUrl}`);
  say("dev", `  Chain RPC     ${rpcUrl}   (chain ${chainId})`);
  say("dev", webInstalled ? `  Web app       ${webUrl}   (start here; the guided demo is at ${webUrl}/demo)` : "  Web app       not started (web/node_modules not found)");
  say("dev", `  Presenter mode ${presenterMode ? "ON: the guided demo and the issuer console's overview work without logins" : "off: officers and admins log in"}`);
  say("dev", "");
  say("dev", "  Staff logins for this run (also in .demo-env.json, readable only by you):");
  for (const user of staffUsers) say("dev", `    ${user.username.padEnd(11)} ${user.password}   roles: ${user.roles.join(", ")}`);
  if (presenterMode) say("dev", "  No need to type them here: the web app's sign-in has a button for each.");
  else say("dev", `  One-click sign-in, as on a hosted copy: open ${webUrl}/#presenter=${secrets.presenterCode} once in your browser.`);
  say("dev", "");
  say("dev", '  Create a partner:  npm run partner:create -- --name "Example Pte Ltd" --country SG');
  if (ownNode) say("dev", '  Start clean:       the Reset button in the web app\'s top bar, or "npm run reset" (logins stay the same)');
  if (ownNode) say("dev", '  Demo data:         "npm run seed", or "Start with demo data" when resetting, or "Use the demo partner" in the partner portal');
  say("dev", '  Verify with        "npm run e2e" in another terminal. Ctrl+C stops everything.');
  say("dev", "");
}

main().catch((error) => {
  if (error.message !== "stopped") say("dev", `ERROR: ${error.message}`);
  void shutdown(1);
});
