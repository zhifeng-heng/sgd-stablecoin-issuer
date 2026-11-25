#!/usr/bin/env node
/**
 * npm run keys:show [-- --file .env.railway]
 *
 * Prints the address of each of the six role keys in .env.testnet (or the file --file names), with
 * its explorer link: the address is worked out from the private key here, offline. A private key is
 * never printed, and nothing is sent anywhere.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env-file.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
const { privateKeyToAccount } = require("viem/accounts");

const ROLES = [
  ["admin", "ADMIN_PRIVATE_KEY", "deploys the contract; fund this one from a faucet"],
  ["masterMinter", "MASTER_MINTER_PRIVATE_KEY", "sets the minter's allowance"],
  ["minter", "MINTER_PRIVATE_KEY", "mints, collects, burns"],
  ["pauser", "PAUSER_PRIVATE_KEY", "pauses and unpauses"],
  ["compliance", "COMPLIANCE_PRIVATE_KEY", "freezes and unfreezes"],
  ["attestor", "ATTESTOR_PRIVATE_KEY", "posts the proof of cash"],
];
const EXPLORERS = { 84532: "https://sepolia.basescan.org", 11155111: "https://sepolia.etherscan.io" };

const args = process.argv.slice(2);
const file = path.resolve(root, args.includes("--file") ? args[args.indexOf("--file") + 1] ?? "" : ".env.testnet");
if (!fs.existsSync(file)) {
  console.error(`keys:show: no ${path.basename(file)} found. Make one with "npm run keys:new".`);
  process.exit(1);
}
const env = readEnvFile(file);
const explorer = EXPLORERS[Number(env.CHAIN_ID || 84532)];

console.log(`Addresses of the keys in ${path.basename(file)} (worked out here, offline; no key is shown):\n`);
for (const [role, name, does] of ROLES) {
  const key = env[name] ?? "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.log(`  ${role.padEnd(13)} (missing or not a private key: ${name})`);
    continue;
  }
  const address = privateKeyToAccount(key).address;
  console.log(`  ${role.padEnd(13)} ${address}   ${does}`);
  if (explorer) console.log(`  ${"".padEnd(13)} ${explorer}/address/${address}`);
}
