#!/usr/bin/env node
/**
 * npm run keys:new [-- --force] [-- --file .env.railway]
 *
 * Generates six fresh private keys, one per contract duty, into .env.testnet (file mode 0600,
 * gitignored), or into the file --file names: a hosted copy gets keys of its own, never the laptop's. Prints only the addresses and how much test ETH to send to each.
 * A private key is never printed. An existing .env.testnet is never overwritten without --force,
 * because it may hold keys that already have funds or roles on a deployed contract.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeStandard } from "./env-secrets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
// viem's generatePrivateKey draws 32 bytes from the platform CSPRNG (crypto.getRandomValues).
const { generatePrivateKey, privateKeyToAccount } = require("viem/accounts");

const args = process.argv.slice(2);
const file = path.resolve(root, args.includes("--file") ? args[args.indexOf("--file") + 1] ?? "" : ".env.testnet");
const force = args.includes("--force");
if (!/\.env\.[\w-]+$/.test(path.basename(file))) {
  console.error(`keys:new: --file must name a .env.<something> file (gitignored), not ${path.basename(file)}.`);
  process.exit(1);
}

/**
 * Each key's share of the test ETH, with what it pays for: the split "npm run keys:spread" follows,
 * scaled to whatever there is. Gas on Base Sepolia is tiny (deploying about 0.000013 ETH, a mint's
 * transactions about 0.000003 ETH, measured November 2026), so a tenth of these is plenty.
 */
const ROLES = [
  { role: "admin", env: "ADMIN_PRIVATE_KEY", eth: "0.02", why: "deploys the contract (one large transaction)" },
  { role: "masterMinter", env: "MASTER_MINTER_PRIVATE_KEY", eth: "0.01", why: "sets the minter's allowance" },
  { role: "minter", env: "MINTER_PRIVATE_KEY", eth: "0.05", why: "every mint, permit, collect, burn and return: the busiest key" },
  { role: "pauser", env: "PAUSER_PRIVATE_KEY", eth: "0.01", why: "pause / unpause" },
  { role: "compliance", env: "COMPLIANCE_PRIVATE_KEY", eth: "0.01", why: "freeze / unfreeze" },
  { role: "attestor", env: "ATTESTOR_PRIVATE_KEY", eth: "0.03", why: "posts the reserve figure before every mint and after every payout" },
];

if (fs.existsSync(file) && !force) {
  console.error(`${path.relative(root, file)} already exists and may hold funded keys. Refusing to overwrite it.`);
  console.error("Use the keys in it, or run `npm run keys:new -- --force` to replace them (the old keys are then lost).");
  process.exit(1);
}

const generated = ROLES.map((r) => {
  const key = generatePrivateKey();
  return { ...r, key, address: privateKeyToAccount(key).address };
});

// Written with 0600 from the start, then laid out like every environment's file (scripts/env-secrets.mjs).
// With --force the old file goes; its logins and secrets are made afresh at first use.
fs.writeFileSync(file, "", { mode: 0o600 });
fs.chmodSync(file, 0o600);
const titles = {
  ".env.testnet": "This laptop on Base Sepolia: npm run demo:testnet",
  ".env.railway": "The hosted copy on Railway, Base Sepolia: uploaded by npm run railway:vars",
};
writeStandard(file, titles[path.basename(file)] ?? `${path.basename(file)}: a copy on a public test chain`, {
  CHAIN_ID: "84532",
  RPC_URL: "",
  ETHERSCAN_API_KEY: "",
  LOG_CHUNK_BLOCKS: "10",
  LOW_GAS_WEI: "50000000000000",
  ...Object.fromEntries(generated.map((g) => [g.env, g.key])),
});

const total = ROLES.reduce((sum, r) => sum + Number(r.eth), 0);
console.log(`Wrote six new private keys to ${path.relative(root, file)} (mode 0600, gitignored). They are not shown here.\n`);
console.log("Send Base Sepolia test ETH to each address:\n");
for (const g of generated) {
  console.log(`  ${g.role.padEnd(13)} ${g.address}   ${g.eth.padStart(5)} ETH   ${g.why}`);
}
console.log(`\n  That split asks for ${total.toFixed(2)} ETH, but any total from 0.001 ETH runs the deploy and a demo day:`);
console.log("  gas on Base Sepolia costs about 0.000013 ETH to deploy and 0.000003 ETH per mint.");
console.log("\nSend test ETH from a faucet to just one of the addresses above (the admin's, say), put an RPC URL in");
console.log(".env.testnet, then run: npm run keys:spread   (it shares the ETH out by that split), then: npm run deploy:testnet");
