#!/usr/bin/env node
/**
 * npm run partner:create -- --name "Example Pte Ltd" --country SG [--wallet 0x...]
 *                           [--max-outstanding-cents N] [--max-flows-per-day N]
 *
 * Creates a partner through the issuer's admin API (POST /api/partners) and prints its credentials
 * once: the API key, and the login for its account at the sandbox bank. Nothing is stored here.
 *
 * Who to log in as: ADMIN_USERNAME / ADMIN_PASSWORD from the environment, or the admin login that
 * "npm run demo" wrote to .demo-env.json. ISSUER_URL defaults to .demo-env.json, then localhost:4000.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function args() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    out[match[1]] = match[2] ?? argv[++i];
  }
  return out;
}

function fail(message) {
  console.error(`partner:create: ${message}`);
  process.exit(1);
}

async function call(base, method, pathname, { body, headers } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${pathname} -> HTTP ${response.status}: ${json?.message ?? text}`);
  return json;
}

async function main() {
  const a = args();
  if (!a.name || !a.country) fail('usage: npm run partner:create -- --name "Example Pte Ltd" --country SG [--wallet 0x...]');

  const demoEnvPath = path.join(root, ".demo-env.json");
  const demo = fs.existsSync(demoEnvPath) ? JSON.parse(fs.readFileSync(demoEnvPath, "utf8")) : {};
  const issuer = (process.env.ISSUER_URL ?? demo.issuerUrl ?? "http://localhost:4000").replace(/\/+$/, "");
  const demoAdmin = (demo.staffUsers ?? []).find((u) => u.roles?.includes("admin"));
  const username = process.env.ADMIN_USERNAME ?? demoAdmin?.username;
  const password = process.env.ADMIN_PASSWORD ?? demoAdmin?.password;
  if (!username || !password) fail("no admin login: set ADMIN_USERNAME and ADMIN_PASSWORD, or start the stack with npm run demo.");

  const limits = {};
  if (a["max-outstanding-cents"] !== undefined) limits.maxOutstandingCents = Number(a["max-outstanding-cents"]);
  if (a["max-flows-per-day"] !== undefined) limits.maxFlowsPerDay = Number(a["max-flows-per-day"]);

  const session = await call(issuer, "POST", "/api/auth/login", { body: { username, password } });
  const auth = { authorization: `Bearer ${session.token}` };
  try {
    const created = await call(issuer, "POST", "/api/partners", {
      headers: auth,
      body: {
        name: a.name,
        country: a.country,
        ...(a.wallet ? { walletAddress: a.wallet } : {}),
        ...(Object.keys(limits).length ? { limits } : {}),
      },
    });
    const { partner, apiKey, bank } = created;
    console.log(`Partner ${partner.name} (${partner.id}) created: ${partner.status}.`);
    console.log("\nShown once. Hand these to the partner over a secure channel:\n");
    console.log(`  API key              ${apiKey}`);
    console.log(`  Issuer API           ${issuer}/v1   (reference: ${issuer}/v1/docs)`);
    console.log(`  Sandbox bank API     ${bank.baseUrl}`);
    console.log(`  Bank account id      ${bank.accountId}`);
    console.log(`  Bank account secret  ${bank.accountSecret}   (header x-account-secret)`);
    console.log(`  Standing deposit no. ${partner.bank.standingVirtualAccountNumber ?? "(none: the partner is not active)"}`);
    for (const w of partner.wallets) console.log(`  Wallet               ${w.address} (${w.status})`);
    console.log(`  Limits               ${partner.limits.maxOutstandingCents} cents outstanding, ${partner.limits.maxFlowsPerDay} flows a day`);
  } finally {
    await call(issuer, "POST", "/api/auth/logout", { headers: auth }).catch(() => {});
  }
}

main().catch((error) => fail(error.message));
