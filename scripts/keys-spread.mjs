#!/usr/bin/env node
/**
 * npm run keys:spread [-- --dry-run] [-- --env-file .env.railway]
 *
 * Shares test ETH out among the six role keys in .env.testnet (or the file --env-file names), so a faucet only has to fill one
 * address. The key holding the most sends each other key what it lacks of its share. Shares follow
 * how busy each key is (the same split "npm run keys:new" prints), scaled down when there is less in
 * total than that asks for. No private key is printed.
 *
 * Variables: RPC_URL and CHAIN_ID from .env.testnet (the environment overrides the file).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env-file.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "services", "issuer", "package.json"));
const { createPublicClient, createWalletClient, defineChain, formatEther, http, parseEther } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

/** Each key's share, in ETH, as "npm run keys:new" asks for. */
const SHARE = {
  ADMIN_PRIVATE_KEY: "0.02",
  MASTER_MINTER_PRIVATE_KEY: "0.01",
  MINTER_PRIVATE_KEY: "0.05",
  PAUSER_PRIVATE_KEY: "0.01",
  COMPLIANCE_PRIVATE_KEY: "0.01",
  ATTESTOR_PRIVATE_KEY: "0.03",
};
const label = (name) => name.replace("_PRIVATE_KEY", "").toLowerCase().replace("master_minter", "masterMinter");
/**
 * Kept back on the sender for each transfer. A plain transfer on Base Sepolia costs about 0.0000002 ETH
 * at 0.006 gwei (measured November 2026); this leaves a hundredfold margin.
 */
const FEE_RESERVE = parseEther("0.00002");
/**
 * Below this in total there is nothing worth sharing. Deploying costs about 0.000013 ETH and a mint's
 * three or four transactions about 0.000003 ETH, so 0.0005 ETH already runs a deploy and a demo day.
 */
const MINIMUM = parseEther("0.0005");

function fail(message) {
  console.error(`keys:spread: ${message}`);
  process.exit(1);
}

const cli = process.argv.slice(2);
const file = path.resolve(root, cli.includes("--env-file") ? cli[cli.indexOf("--env-file") + 1] ?? "" : ".env.testnet");
if (!fs.existsSync(file)) fail(`no ${path.basename(file)} found. Run "npm run keys:new" first.`);
const env = { ...readEnvFile(file), ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)) };
if (!env.RPC_URL) fail(`RPC_URL is empty in ${path.basename(file)}. Put your provider's HTTPS URL there first.`);
const chainId = Number(env.CHAIN_ID || 84532);
const dryRun = process.argv.includes("--dry-run");

const chain = defineChain({
  id: chainId,
  name: `Chain ${chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [env.RPC_URL] } },
});
const transport = http(env.RPC_URL, { timeout: 30_000, retryCount: 3 });
const client = createPublicClient({ chain, transport });

const reported = await client.getChainId().catch((error) => fail(`the RPC did not answer: ${error.shortMessage ?? error.message}`));
if (reported !== chainId) fail(`the RPC at RPC_URL is chain ${reported}, but CHAIN_ID is ${chainId}.`);

const keys = [];
for (const name of Object.keys(SHARE)) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(env[name] ?? "")) fail(`${name} is missing or not a 32-byte hex private key.`);
  const account = privateKeyToAccount(env[name]);
  keys.push({ name, account, balance: await client.getBalance({ address: account.address }) });
}

const show = (title) => {
  console.log(title);
  for (const k of keys) console.log(`  ${label(k.name).padEnd(13)} ${k.account.address}  ${formatEther(k.balance)} ETH`);
};
show(`Chain ${chainId} at ${new URL(env.RPC_URL).host}. Balances now:`);

const total = keys.reduce((sum, k) => sum + k.balance, 0n);
if (total < MINIMUM) {
  fail(`there is ${formatEther(total)} ETH in all, too little to share. Send test ETH from a faucet to any one of the addresses above, then run this again.`);
}

// Shares scaled to what there is, less what the transfers cost.
const asked = Object.values(SHARE).reduce((sum, eth) => sum + parseEther(eth), 0n);
const available = total - FEE_RESERVE * 6n;
const scale = (wei) => (available >= asked ? wei : (wei * available) / asked);
const target = Object.fromEntries(Object.entries(SHARE).map(([name, eth]) => [name, scale(parseEther(eth))]));

const sender = keys.reduce((best, k) => (k.balance > best.balance ? k : best));
const sends = keys
  .filter((k) => k !== sender && k.balance < target[k.name])
  .map((k) => ({ to: k, value: target[k.name] - k.balance }));

if (sends.length === 0) {
  console.log("\nEvery key already has its share. Nothing to send.");
  process.exit(0);
}
console.log(`\n${label(sender.name)} sends ${available >= asked ? "each key its share" : "each key a share of what there is"}:`);
for (const s of sends) console.log(`  ${formatEther(s.value)} ETH to ${label(s.to.name)}`);
if (dryRun) {
  console.log("\nDry run: nothing sent.");
  process.exit(0);
}

const wallet = createWalletClient({ account: sender.account, chain, transport });
for (const s of sends) {
  const hash = await wallet.sendTransaction({ to: s.to.account.address, value: s.value });
  const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 });
  if (receipt.status !== "success") fail(`the transfer to ${label(s.to.name)} failed (tx ${hash}).`);
  console.log(`  sent to ${label(s.to.name)} (tx ${hash.slice(0, 12)}…)`);
}

for (const k of keys) k.balance = await client.getBalance({ address: k.account.address });
show("\nBalances after:");
console.log("\nNext: npm run deploy:testnet");
