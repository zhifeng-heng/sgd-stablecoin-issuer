#!/usr/bin/env node
/**
 * npm run reset
 *
 * Empties the demo that "npm run demo" is running, without stopping it: every customer, partner,
 * payment, coin and ledger line goes, and the contract is deployed again on an empty chain. The web
 * app stays up and every login stays the same. The same thing the Reset button in the web app does.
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

console.log("Resetting: stopping the issuer, the bank and the chain, wiping both sets of books, deploying a fresh contract ...");
const began = Date.now();
let response;
try {
  response = await fetch(`${demo.controlUrl}/reset`, {
    method: "POST",
    headers: { "x-reset-token": demo.resetToken },
    signal: AbortSignal.timeout(240_000),
  });
} catch {
  fail('the demo is not running. "npm run demo" starts with clean data anyway.');
}
const body = await response.json().catch(() => ({}));
if (!response.ok) fail(body.message ?? `HTTP ${response.status}`);
console.log(`Done in ${((Date.now() - began) / 1000).toFixed(1)} s. Empty books, a fresh contract, the same logins.`);
console.log("Open pages reload themselves. Partners created before the reset are gone: npm run partner:create makes a new one.");
