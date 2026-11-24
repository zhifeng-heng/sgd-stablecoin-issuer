#!/usr/bin/env node
/**
 * npm run seed
 *
 * Loads demo data into the running "npm run demo": a demo partner, Tidewell Payments Pte. Ltd., with a
 * screened wallet and four real flows (S$1,000 issued by policy, S$5,000 issued by the treasury
 * officer, S$500 redeemed, S$50,000 paid and waiting for two officers). If the demo partner is
 * already there, it prints its login instead of making a second one. See scripts/demo-data.mjs.
 *
 * With --issuer <url> it loads a hosted copy instead, signing in with the issuer's PRESENTER_CODE.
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

/*
 * A hosted copy:  PRESENTER_CODE=<the issuer's code> npm run seed -- --issuer https://api.example.com
 * The code goes in the environment, not on the command line, so it stays out of the process list.
 * Nothing here needs a staff password or a key: the presenter code signs the officers in, and the
 * demo partner's credentials are saved in the issuer's presenter kit for one-click sign-in.
 */
const args = process.argv.slice(2);
const issuerArg = args.includes("--issuer") ? args[args.indexOf("--issuer") + 1] : null;
if (args.includes("--issuer")) {
  if (!issuerArg || !/^https?:\/\//.test(issuerArg)) fail("--issuer needs the issuer's address, for example --issuer https://api.example.com");
  const code = process.env.PRESENTER_CODE;
  if (!code) fail("set PRESENTER_CODE to the issuer's presenter code, for example: PRESENTER_CODE=... npm run seed -- --issuer https://api.example.com");
  const issuerUrl = issuerArg.replace(/\/+$/, "");
  const { DEMO_PARTNER_NAME, loadDemoData, savedDemoPartner } = await import("./demo-data.mjs");
  try {
    const existing = await savedDemoPartner(issuerUrl, code);
    if (existing) {
      console.log(`${existing.name} is already there on ${issuerUrl} (loaded ${existing.loadedAt ?? "earlier"}). Nothing to do.`);
      process.exit(0);
    }
    console.log(`Loading demo data on ${issuerUrl}: ${DEMO_PARTNER_NAME} and four real flows on its chain ...`);
    const began = Date.now();
    const partner = await loadDemoData({ issuerUrl, presenterCode: code, say: (line) => console.log(`  ${line}`) });
    console.log(`Done in ${((Date.now() - began) / 1000).toFixed(1)} s. ${partner.name} (${partner.partnerId}) is saved in the presenter kit.`);
    console.log("In the web app, a browser that holds the presenter code signs in as it in one click. One S$50,000 mint is waiting in Approvals.");
    process.exit(0);
  } catch (error) {
    fail(error.message);
  }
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
console.log("In the web app, the partner portal's one-click sign-in uses these. One S$50,000 mint is waiting in the issuer console's Approvals tab.");
