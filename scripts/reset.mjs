#!/usr/bin/env node
/**
 * npm run reset [-- --demo-data]
 *
 * Empties the demo that "npm run demo" is running, without stopping it: every customer, partner,
 * payment, coin and ledger line goes, and the contract is deployed again on an empty chain. The web
 * app stays up and every login stays the same. The same thing the Reset button in the web app does.
 * With --demo-data it loads demo data straight after (see npm run seed).
 *
 * It asks the running "npm run demo" to do it, through its control port on this machine, with the
 * reset token that run wrote to .demo-env.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".demo-env.json");

function fail(message) {
  console.error(`reset: ${message}`);
  process.exit(1);
}

const demo = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, "utf8")) : null;
if (!demo?.controlUrl || !demo?.resetToken) {
  fail('no running demo found. "npm run demo" starts with clean data anyway.');
}

const withData = process.argv.includes("--demo-data");
console.log(`Resetting: stopping the issuer, the bank and the chain, wiping both sets of books, deploying a fresh contract${withData ? ", then loading demo data" : ""} ...`);
const began = Date.now();
let response;
try {
  response = await fetch(`${demo.controlUrl}/reset`, {
    method: "POST",
    headers: { "x-reset-token": demo.resetToken, "content-type": "application/json" },
    body: JSON.stringify({ demoData: withData }),
    signal: AbortSignal.timeout(240_000),
  });
} catch {
  fail('the demo is not running. "npm run demo" starts with clean data anyway.');
}
const body = await response.json().catch(() => ({}));
if (!response.ok) fail(body.message ?? `HTTP ${response.status}`);
console.log(`Done in ${((Date.now() - began) / 1000).toFixed(1)} s. ${body.partner ? `Fresh books with demo data: ${body.partner.name}, API key ${body.partner.apiKey}.` : "Empty books, a fresh contract, the same logins."}`);
console.log(body.partner ? "One S$50,000 mint is waiting in the issuer console's Approvals tab." : "Open pages reload themselves. Partners from before the reset are gone: npm run seed loads a demo partner.");
