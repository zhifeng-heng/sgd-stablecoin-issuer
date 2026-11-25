#!/usr/bin/env node
/**
 * npm run deploy:testnet
 *
 * Deploys the token to a public testnet (Base Sepolia by default) with the six role keys in
 * .env.testnet (from `npm run keys:new`), or in the file `--env-file` names, and writes the record:
 *  - for .env.testnet, the laptop's own contract: contracts/deployments/laptop/<chainId>.json
 *    (gitignored; npm run demo:testnet reads it);
 *  - for any other file (.env.railway, the hosted copy's keys): contracts/deployments/<chainId>.json,
 *    which is committed, because a hosted copy is built from the repository.
 * Two copies never share a contract or its keys. When
 * ETHERSCAN_API_KEY is set, verifies the source on the block explorer with @nomicfoundation/hardhat-verify.
 * Verification is optional: the deployment works without it.
 *
 * Variables (from .env.testnet, overridden by the environment): CHAIN_ID (default 84532), RPC_URL,
 * ADMIN_PRIVATE_KEY ... ATTESTOR_PRIVATE_KEY, ETHERSCAN_API_KEY (optional), CONFIRMATIONS (default 2).
 * No private key is ever printed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env-file.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
const { createPublicClient, formatEther, http } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

const ROLE_ENV = {
  admin: "ADMIN_PRIVATE_KEY",
  masterMinter: "MASTER_MINTER_PRIVATE_KEY",
  minter: "MINTER_PRIVATE_KEY",
  pauser: "PAUSER_PRIVATE_KEY",
  compliance: "COMPLIANCE_PRIVATE_KEY",
  attestor: "ATTESTOR_PRIVATE_KEY",
};
const EXPLORERS = { 84532: "https://sepolia.basescan.org", 11155111: "https://sepolia.etherscan.io" };

const args = process.argv.slice(2);
const envFile = path.resolve(root, args.includes("--env-file") ? args[args.indexOf("--env-file") + 1] ?? "" : ".env.testnet");
const forLaptop = path.basename(envFile) === ".env.testnet";
const fileEnv = readEnvFile(envFile);
const env = { ...fileEnv, ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v !== "")) };
env.CHAIN_ID ||= "84532";

function fail(message) {
  console.error(`deploy:testnet: ${message}`);
  process.exit(1);
}

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main() {
  if (!fs.existsSync(envFile) && !process.env.ADMIN_PRIVATE_KEY) {
    fail(`no ${path.basename(envFile)} found. Run "npm run keys:new" first, fund the addresses, and set RPC_URL in it.`);
  }
  if (!env.RPC_URL) fail(`RPC_URL is empty. Put your provider's HTTPS URL for the chain in ${path.basename(envFile)} (see DEPLOY.md).`);
  const chainId = Number(env.CHAIN_ID);
  if (chainId === 31337) fail("CHAIN_ID 31337 is the local devnet; use npm run demo for that.");

  const client = createPublicClient({ transport: http(env.RPC_URL, { timeout: 20_000, retryCount: 3 }) });
  const reported = await client.getChainId().catch((error) => fail(`the RPC did not answer: ${error.shortMessage ?? error.message}`));
  if (reported !== chainId) fail(`the RPC at RPC_URL is chain ${reported}, but CHAIN_ID is ${chainId}.`);

  console.log(`Chain ${chainId} at ${new URL(env.RPC_URL).host}. Gas balances of the role keys:`);
  const balances = {};
  for (const [role, name] of Object.entries(ROLE_ENV)) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(env[name] ?? "")) fail(`${name} is missing or not a 32-byte hex private key.`);
    const address = privateKeyToAccount(env[name]).address;
    balances[role] = await client.getBalance({ address });
    console.log(`  ${role.padEnd(13)} ${address}  ${formatEther(balances[role])} ETH`);
  }
  for (const role of ["admin", "masterMinter"]) {
    if (balances[role] === 0n) fail(`the ${role} key has no ETH; it sends a transaction during the deployment. Fund it first.`);
  }

  const deploymentFile = forLaptop
    ? path.join(root, "contracts", "deployments", "laptop", `${chainId}.json`)
    : path.join(root, "contracts", "deployments", `${chainId}.json`);
  const hardhatEnv = { ...process.env, ...env, CHAIN_ID: String(chainId), DEPLOYMENT_FILE: deploymentFile };
  const hardhat = path.join(root, "contracts", "node_modules", ".bin", "hardhat");
  const code = await run(hardhat, ["run", "scripts/deploy.ts", "--network", "target"], { cwd: path.join(root, "contracts"), env: hardhatEnv });
  if (code !== 0) fail("the deployment failed (see above).");

  const deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
  const explorer = EXPLORERS[chainId];
  console.log(`\nDeployed ${deployment.token.symbol} at ${deployment.address} (block ${deployment.deploymentBlock}).`);
  if (explorer) console.log(`  ${explorer}/address/${deployment.address}`);
  console.log(`  Deployment record: ${path.relative(root, deploymentFile)} (the issuer reads it at startup)`);

  if (!env.ETHERSCAN_API_KEY) {
    console.log("\nSource verification skipped: set ETHERSCAN_API_KEY (a free Etherscan key covers Basescan too) to verify.");
    return;
  }
  // The explorer needs a little while to index a new contract; verification is retried a few times.
  const args = ["verify", "--network", "target", deployment.address, ...deployment.constructorArgs.map(String)];
  for (let attempt = 1; attempt <= 5; attempt++) {
    console.log(`\nVerifying the source on the explorer (attempt ${attempt}) ...`);
    const verified = await run(hardhat, args, { cwd: path.join(root, "contracts"), env: hardhatEnv });
    if (verified === 0) {
      if (explorer) console.log(`Verified: ${explorer}/address/${deployment.address}#code`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  console.log("\nVerification did not succeed (the deployment itself is fine). Retry later with:");
  console.log(`  cd contracts && npx hardhat verify --network target ${deployment.address} ${deployment.constructorArgs.map((a) => JSON.stringify(String(a))).join(" ")}`);
  console.log("  (with RPC_URL, CHAIN_ID and ETHERSCAN_API_KEY set in the environment)");
}

main().catch((error) => fail(error.message));
