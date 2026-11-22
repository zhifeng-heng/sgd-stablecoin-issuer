#!/usr/bin/env node
/**
 * npm run railway:vars [-- --rotate NAME[,NAME]] [--staff-users FILE] [--env-file FILE] [--dry-run]
 *
 * Puts the stack's secrets into the Railway project that this working copy is linked to, so that
 * .railway/railway.ts can leave every one of them as preserve() and hold no secret itself.
 *
 * From files, so nothing secret is typed on a command line or kept in shell history:
 *   .env.testnet        (npm run keys:new)  the six *_PRIVATE_KEY values and RPC_URL
 *   .staff-users.json   officer and admin logins (copy deploy/aws/staff-users.example.json)
 * Generated here, once (re-runs keep them):
 *   BANK_API_KEY, BANK_WEBHOOK_SECRET, TRACKING_SECRET.
 *   --rotate BANK_API_KEY makes a new one; DEPLOY-RAILWAY.md says what each rotation costs.
 *
 * Every value is written through the Railway CLI's standard input (`railway variable set NAME
 * --stdin`), never as a command-line argument, so no value appears in the process list. Values
 * already in Railway are read back to see which names exist; they are never printed. Writes use
 * --skip-deploys, so nothing restarts until you redeploy at the end.
 *
 * Needs: the Railway CLI, logged in (`railway login`) and linked (`railway link`).
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "../env-file.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const ROLE_KEYS = [
  "ADMIN_PRIVATE_KEY",
  "MASTER_MINTER_PRIVATE_KEY",
  "MINTER_PRIVATE_KEY",
  "PAUSER_PRIVATE_KEY",
  "COMPLIANCE_PRIVATE_KEY",
  "ATTESTOR_PRIVATE_KEY",
];
const hex = (bytes) => () => crypto.randomBytes(bytes).toString("hex");
/** Generated secrets: 32 random bytes each (64 hex characters; TRACKING_SECRET needs 32+). */
const GENERATED = {
  BANK_API_KEY: hex(32),
  BANK_WEBHOOK_SECRET: hex(32),
  TRACKING_SECRET: hex(32),
};
/** Which service gets which name. The two shared ones go to both: they are one secret between them. */
const TARGETS = {
  BANK_API_KEY: ["issuer", "bank"],
  BANK_WEBHOOK_SECRET: ["issuer", "bank"],
  TRACKING_SECRET: ["issuer"],
  STAFF_USERS: ["issuer"],
  RPC_URL: ["issuer"],
  ...Object.fromEntries(ROLE_KEYS.map((name) => [name, ["issuer"]])),
};
const STAFF_ROLES = ["treasury", "compliance", "admin"];

function fail(message) {
  console.error(`railway:vars: ${message}`);
  process.exit(1);
}

function parseArgs() {
  const out = {
    rotate: [],
    staffUsers: path.join(root, ".staff-users.json"),
    envFile: path.join(root, ".env.testnet"),
    dryRun: false,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split("=", 2);
    const value = () => inline ?? argv[++i];
    if (flag === "--rotate") out.rotate.push(...value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (flag === "--staff-users") out.staffUsers = path.resolve(value());
    else if (flag === "--env-file") out.envFile = path.resolve(value());
    else if (flag === "--dry-run") out.dryRun = true;
    else fail(`unknown option ${flag}`);
  }
  for (const name of out.rotate) {
    if (!(name in GENERATED)) fail(`--rotate ${name}: only ${Object.keys(GENERATED).join(", ")} can be rotated here.`);
  }
  return out;
}

/** Runs the Railway CLI. `input` is written to its standard input and never shown. */
function railway(args, { input } = {}) {
  const result = spawnSync("railway", args, { encoding: "utf8", input });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      fail("the Railway CLI is not installed. Install it (npm i -g @railway/cli), then run railway login.");
    }
    fail(`could not run the Railway CLI: ${result.error.message}`);
  }
  if (result.status !== 0) fail(`railway ${args[0]} ${args[1] ?? ""} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

/**
 * The names a service already has. Values come back too (the CLI has no names-only mode), so they
 * stay in this function and only the names leave it.
 */
function existingNames(serviceName) {
  const out = railway(["variable", "list", "--kv", "--service", serviceName]);
  const names = new Set();
  for (const line of out.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) names.add(line.slice(0, eq).trim());
  }
  return names;
}

function checkValue(name, value) {
  if (!value) fail(`${name} is empty.`);
  if (/[\r\n]/.test(value)) fail(`${name} contains a line break; Railway variables here are single-line.`);
}

/** Same rules as the issuer applies in hosted mode (services/issuer/src/config.ts), checked before upload. */
function readStaffUsers(file) {
  if (!fs.existsSync(file)) {
    fail(`${path.relative(root, file)} not found. Copy deploy/aws/staff-users.example.json there, set real names and passwords (12+ characters), and chmod 600 it.`);
  }
  if ((fs.statSync(file).mode & 0o077) !== 0) {
    console.warn(`railway:vars: warning: ${path.relative(root, file)} is readable by others; run chmod 600 on it.`);
  }
  let users;
  try {
    users = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(`${path.relative(root, file)} is not valid JSON.`);
  }
  if (!Array.isArray(users) || users.length === 0) fail("the staff users file must be a JSON array with at least one user.");
  const seen = new Set();
  for (const u of users) {
    const username = String(u?.username ?? "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,40}$/.test(username)) fail(`staff user "${username}": invalid username.`);
    if (seen.has(username)) fail(`staff user "${username}" appears twice.`);
    seen.add(username);
    if (!String(u.displayName ?? "").trim()) fail(`staff user "${username}" needs a displayName.`);
    if (!Array.isArray(u.roles) || u.roles.length === 0 || u.roles.some((r) => !STAFF_ROLES.includes(r))) {
      fail(`staff user "${username}" needs roles from ${STAFF_ROLES.join(", ")}.`);
    }
    if (typeof u.password !== "string" || u.password.length < 12) fail(`staff user "${username}": the password must be at least 12 characters.`);
    if (/change-me/i.test(u.password)) fail(`staff user "${username}" still has the example password.`);
  }
  const has = (role) => users.filter((u) => u.roles.includes(role)).length;
  if (has("admin") === 0) fail("no user has the admin role: nobody could create partners.");
  if (has("treasury") === 0 || has("compliance") === 0) {
    console.warn("railway:vars: warning: mints above S$10,000 need a treasury and a compliance officer; one of the roles has nobody.");
  }
  return JSON.stringify(users);
}

function main() {
  const options = parseArgs();

  // Fails with the CLI's own message if this working copy is not linked to a project.
  railway(["status"]);

  const testnetFile = options.envFile;
  if (!fs.existsSync(testnetFile)) {
    fail(`no ${path.relative(root, testnetFile)}. Run "npm run keys:new" and "npm run deploy:testnet" first (DEPLOY-RAILWAY.md, step 2).`);
  }
  const testnet = readEnvFile(testnetFile);

  const fromFiles = {};
  for (const name of ROLE_KEYS) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(testnet[name] ?? "")) fail(`${name} in .env.testnet is missing or not a 32-byte hex key.`);
    fromFiles[name] = testnet[name];
  }
  if (new Set(ROLE_KEYS.map((n) => fromFiles[n].toLowerCase())).size !== ROLE_KEYS.length) {
    fail("two of the role keys in .env.testnet are the same.");
  }
  if (!/^https:\/\/\S+$/.test(testnet.RPC_URL ?? "")) {
    fail("RPC_URL in .env.testnet must be your provider's https:// URL (DEPLOY-RAILWAY.md, step 2).");
  }
  fromFiles.RPC_URL = testnet.RPC_URL;
  fromFiles.STAFF_USERS = readStaffUsers(options.staffUsers);

  const services = [...new Set(Object.values(TARGETS).flat())];
  const existing = Object.fromEntries(services.map((name) => [name, existingNames(name)]));

  /** One entry per name: the value to write (null = leave what is there) and why. */
  const plan = [];
  for (const [name, value] of Object.entries(fromFiles)) {
    plan.push({ name, value, action: TARGETS[name].every((s) => existing[s].has(name)) ? "updated" : "created" });
  }
  for (const [name, make] of Object.entries(GENERATED)) {
    if (options.rotate.includes(name)) plan.push({ name, value: make(), action: "rotated" });
    else if (TARGETS[name].every((s) => existing[s].has(name))) plan.push({ name, value: null, action: "kept (already set)" });
    else plan.push({ name, value: make(), action: "created (generated)" });
  }
  for (const item of plan) if (item.value !== null) checkValue(item.name, item.value);

  console.log(`Railway variables${options.dryRun ? " (dry run: nothing written)" : ""}:`);
  for (const item of plan.sort((a, b) => a.name.localeCompare(b.name))) {
    const where = TARGETS[item.name].join(", ");
    console.log(`  ${item.name.padEnd(28)} ${item.action.padEnd(20)} -> ${where}`);
    if (options.dryRun || item.value === null) continue;
    for (const serviceName of TARGETS[item.name]) {
      railway(["variable", "set", item.name, "--stdin", "--service", serviceName, "--skip-deploys"], { input: item.value });
    }
  }

  if (options.dryRun) return;
  console.log(
    [
      "",
      "Written. Nothing has restarted yet (--skip-deploys).",
      "Next:  railway up --service bank  &&  railway up --service issuer  &&  railway up --service web",
      "       (or push to the branch, if the services are connected to GitHub)",
    ].join("\n"),
  );
}

main();
