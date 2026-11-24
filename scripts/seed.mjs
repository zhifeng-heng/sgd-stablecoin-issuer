#!/usr/bin/env node
/**
 * npm run seed
 *
 * Loads demo data into the running "npm run demo": a demo partner, Tidewell Payments Pte. Ltd., with a
 * screened wallet and four real flows (S$1,000 issued by policy, S$5,000 issued by the treasury
 * officer, S$500 redeemed, S$50,000 paid and waiting for two officers). If the demo partner is
 * already there, it prints its login instead of making a second one. See scripts/demo-data.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".demo-env.json");

function fail(message) {
  console.error(`seed: ${message}`);
  process.exit(1);
}

const demo = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, "utf8")) : null;
if (!demo?.controlUrl || !demo?.resetToken) fail('no running demo found. Start it with "npm run demo" first.');

console.log("Loading demo data: a demo partner and four real flows on the chain ...");
const began = Date.now();
let response;
try {
  response = await fetch(`${demo.controlUrl}/seed`, { method: "POST", headers: { "x-reset-token": demo.resetToken }, signal: AbortSignal.timeout(240_000) });
} catch {
  fail('the demo is not running. Start it with "npm run demo" first.');
}
const body = await response.json().catch(() => ({}));
if (!response.ok) fail(body.message ?? `HTTP ${response.status}`);
const p = body.partner;
console.log(body.created ? `Done in ${((Date.now() - began) / 1000).toFixed(1)} s.` : "The demo partner is already there (loaded earlier):");
console.log("");
console.log(`  Partner              ${p.name} (${p.partnerId})`);
console.log(`  API key              ${p.apiKey}`);
console.log(`  Bank account id      ${p.bankAccountId}`);
console.log(`  Bank account secret  ${p.bankSecret}`);
console.log(`  Wallet               ${p.wallet.address}`);
console.log("");
console.log("In the web app, the partner portal's \"Use the demo partner\" signs in with these. One S$50,000 mint is waiting in the issuer console's Approvals tab.");
