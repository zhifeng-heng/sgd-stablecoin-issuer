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
 *                           showroom works without logins; staff logins are printed as well.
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
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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
const PORTS = { rpc: 8545, issuer: 4000, bank: 4100, web: 5173 };
const rpcUrl = ownNode ? `http://127.0.0.1:${PORTS.rpc}` : process.env.RPC_URL;
const issuerUrl = `http://localhost:${PORTS.issuer}`;
const bankUrl = `http://localhost:${PORTS.bank}`;
const webUrl = `http://localhost:${PORTS.web}`;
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
    if (shuttingDown || options.oneShot) return;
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
    ...(webInstalled ? [["web app", PORTS.web]] : []),
  ];
  for (const [what, port] of needed) {
    if (await portInUse(port)) throw new Error(`Port ${port} (${what}) is already in use. Stop whatever is listening there and try again.`);
  }

  const deploymentFile = at("contracts", "deployments", `${chainId}.json`);
  const freshDeployment = ownNode || process.env.REDEPLOY === "1" || !fs.existsSync(deploymentFile);

  // A fresh contract starts with zero supply, so the bank and the issuer must start from empty books too.
  // Only the databases are wiped; the downloaded sanctions list (data/sanctions) is kept between runs.
  if (freshDeployment) {
    for (const dir of [at("services", "bank", "data", "pg"), at("services", "issuer", "data", "pg")]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (ownNode) fs.rmSync(deploymentFile, { force: true });
    say("dev", "local databases wiped (fresh contract, fresh books)");
  } else {
    say("dev", `keeping existing deployment and databases for chain ${chainId} (set REDEPLOY=1 to start over)`);
  }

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
    ...secrets,
    staffUsers,
  };
  fs.writeFileSync(at(".demo-env.json"), JSON.stringify(demoEnv, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(at(".demo-env.json"), 0o600);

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
  if (freshDeployment) {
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
      },
    });
  }

  say("dev", "");
  say("dev", `Stack is up${rehearse ? " (rehearsal: public-chain settings on a local node)" : ""}.`);
  say("dev", `  Issuer API    ${issuerUrl}   (partner API docs: ${issuerUrl}/v1/docs)`);
  say("dev", `  Sandbox bank  ${bankUrl}`);
  say("dev", `  Chain RPC     ${rpcUrl}   (chain ${chainId})`);
  say("dev", webInstalled ? `  Web app       ${webUrl}   (start here; the guided demo is at ${webUrl}/demo)` : "  Web app       not started (web/node_modules not found)");
  say("dev", `  Presenter mode ${presenterMode ? "ON: the guided demo and the control room work without logins" : "off: officers and admins log in"}`);
  say("dev", "");
  say("dev", "  Staff logins for this run (also in .demo-env.json, readable only by you):");
  for (const user of staffUsers) say("dev", `    ${user.username.padEnd(11)} ${user.password}   roles: ${user.roles.join(", ")}`);
  say("dev", "");
  say("dev", '  Create a partner:  npm run partner:create -- --name "Example Pte Ltd" --country SG');
  say("dev", '  Verify with        "npm run e2e" in another terminal. Ctrl+C stops everything.');
  say("dev", "");
}

main().catch((error) => {
  if (error.message !== "stopped") say("dev", `ERROR: ${error.message}`);
  void shutdown(1);
});
