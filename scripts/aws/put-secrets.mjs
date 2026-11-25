#!/usr/bin/env node
/**
 * npm run aws:put-secrets [-- --rotate NAME[,NAME]] [--staff-users FILE] [--env-file FILE] [--dry-run]
 *
 * Writes the stack's secrets to Parameter Store as SecureString parameters under the sandbox's
 * parameter path (Terraform output ssm_parameter_path). The AWS host reads them at every start.
 *
 * From files, so nothing secret is typed on a command line or kept in shell history:
 *   .env.testnet        (npm run keys:new)  the six *_PRIVATE_KEY values and RPC_URL
 *   .staff-users.json   officer and admin logins (copy deploy/aws/staff-users.example.json)
 * Generated here, once (re-runs keep them):
 *   POSTGRES_PASSWORD, ISSUER_DB_PASSWORD, BANK_DB_PASSWORD, BANK_API_KEY, BANK_WEBHOOK_SECRET,
 *   TRACKING_SECRET. --rotate BANK_API_KEY,TRACKING_SECRET makes new ones (DEPLOY-AWS.md says what
 *   each rotation does). The three database passwords need --allow-db as well, because Postgres
 *   keeps the old one until you change it there too (DEPLOY-AWS.md, "Rotate secrets").
 *
 * Each value goes to `aws ssm put-parameter --cli-input-json file://...` through a temporary file
 * (mode 0600, in a private temp folder, deleted at once). No value is ever printed, logged or
 * passed as a command-line argument. Values from the files are always written, so editing
 * .staff-users.json and re-running updates the logins; then run npm run aws:deploy to apply.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readEnvFile } from "../env-file.mjs";
import { root, tfOutputs } from "./tf-output.mjs";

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
  POSTGRES_PASSWORD: hex(32),
  ISSUER_DB_PASSWORD: hex(32),
  BANK_DB_PASSWORD: hex(32),
  BANK_API_KEY: hex(32),
  BANK_WEBHOOK_SECRET: hex(32),
  TRACKING_SECRET: hex(32),
};
/** Postgres sets these once, when the database is first created; changing them here would lock the services out. */
const NO_ROTATE = new Set(["POSTGRES_PASSWORD", "ISSUER_DB_PASSWORD", "BANK_DB_PASSWORD"]);
const STAFF_ROLES = ["treasury", "compliance", "admin"];
const MAX_VALUE_BYTES = 4096; // Parameter Store standard tier (free)

function fail(message) {
  console.error(`put-secrets: ${message}`);
  process.exit(1);
}

function parseArgs() {
  const out = { rotate: [], staffUsers: path.join(root, ".staff-users.json"), envFile: path.join(root, ".env.testnet"), dryRun: false, allowDb: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split("=", 2);
    const value = () => inline ?? argv[++i];
    if (flag === "--rotate") out.rotate.push(...value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (flag === "--staff-users") (out.staffUsers = path.resolve(value())), (out.staffUsersGiven = true);
    else if (flag === "--env-file") out.envFile = path.resolve(value());
    else if (flag === "--dry-run") out.dryRun = true;
    else if (flag === "--allow-db") out.allowDb = true;
    else fail(`unknown option ${flag}`);
  }
  for (const name of out.rotate) {
    if (!(name in GENERATED)) fail(`--rotate ${name}: only ${Object.keys(GENERATED).join(", ")} can be rotated here.`);
    if (NO_ROTATE.has(name) && !out.allowDb) {
      fail(`--rotate ${name}: Postgres keeps the password it was created with, so the services would be locked out. Follow DEPLOY-AWS.md ("Rotate secrets"), which adds --allow-db and an ALTER ROLE step.`);
    }
  }
  return out;
}

function aws(args) {
  const result = spawnSync("aws", args, { encoding: "utf8" });
  if (result.error) fail(`could not run the AWS CLI: ${result.error.message}`);
  if (result.status !== 0) fail(`aws ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Names that already exist. Only names are asked for; values are never decrypted. */
function existingNames(names, region) {
  const found = new Set();
  for (let i = 0; i < names.length; i += 10) {
    const out = aws(["ssm", "get-parameters", "--region", region, "--names", ...names.slice(i, i + 10), "--query", "Parameters[].Name", "--output", "json"]);
    for (const name of JSON.parse(out)) found.add(name);
  }
  return found;
}

function checkValue(name, value) {
  if (!value) fail(`${name} is empty.`);
  if (value.includes("'") || /[\r\n]/.test(value)) fail(`${name} contains a single quote or a line break, which the host's env file cannot hold.`);
  if (Buffer.byteLength(value) > MAX_VALUE_BYTES) fail(`${name} is longer than ${MAX_VALUE_BYTES} bytes (Parameter Store standard tier).`);
}

/** Same rules as the issuer applies in hosted mode (services/issuer/src/config.ts), checked before upload. */
/** The logins: STAFF_USERS in the keys file (the standard layout, scripts/env-secrets.mjs), or a JSON file. */
function readStaffUsers(file, fromEnv) {
  if (fromEnv) {
    try {
      return checkStaffUsers(JSON.parse(fromEnv));
    } catch (error) {
      fail(`STAFF_USERS in the keys file is not a JSON list of logins (${error.message}).`);
    }
  }
  if (!fs.existsSync(file)) {
    fail(`${path.relative(root, file)} not found. Copy deploy/aws/staff-users.example.json there, set real names and passwords (12+ characters), and chmod 600 it.`);
  }
  if ((fs.statSync(file).mode & 0o077) !== 0) console.warn(`put-secrets: warning: ${path.relative(root, file)} is readable by others; run chmod 600 on it.`);
  let users;
  try {
    users = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(`${path.relative(root, file)} is not valid JSON.`);
  }
  return checkStaffUsers(users);
}

function checkStaffUsers(users) {
  if (!Array.isArray(users) || users.length === 0) fail("the staff users file must be a JSON array with at least one user.");
  const seen = new Set();
  for (const u of users) {
    const username = String(u?.username ?? "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,40}$/.test(username)) fail(`staff user "${username}": invalid username.`);
    if (seen.has(username)) fail(`staff user "${username}" appears twice.`);
    seen.add(username);
    if (!String(u.displayName ?? "").trim()) fail(`staff user "${username}" needs a displayName.`);
    if (!Array.isArray(u.roles) || u.roles.length === 0 || u.roles.some((r) => !STAFF_ROLES.includes(r))) fail(`staff user "${username}" needs roles from ${STAFF_ROLES.join(", ")}.`);
    if (typeof u.password !== "string" || u.password.length < 12) fail(`staff user "${username}": the password must be at least 12 characters.`);
    if (/change-me/i.test(u.password)) fail(`staff user "${username}" still has the example password.`);
  }
  const has = (role) => users.filter((u) => u.roles.includes(role)).length;
  if (has("admin") === 0) fail("no user has the admin role: nobody could create partners.");
  if (has("treasury") === 0 || has("compliance") === 0) console.warn("put-secrets: warning: mints above S$10,000 need a treasury and a compliance officer; one of the roles has nobody.");
  return JSON.stringify(users);
}

function main() {
  const options = parseArgs();
  let outputs;
  try {
    outputs = tfOutputs();
  } catch (error) {
    fail(error.message);
  }
  const { region, ssm_parameter_path: prefix, chain_id: chainId } = outputs;

  const testnetFile = options.envFile;
  if (!fs.existsSync(testnetFile)) fail(`no ${path.relative(root, testnetFile)}. Run "npm run keys:new" and "npm run deploy:testnet" first (DEPLOY-AWS.md, step 7).`);
  const testnet = readEnvFile(testnetFile);
  if (testnet.CHAIN_ID && Number(testnet.CHAIN_ID) !== Number(chainId)) fail(`.env.testnet is for chain ${testnet.CHAIN_ID}, but Terraform's chain_id is ${chainId}.`);

  const fromFiles = {};
  for (const name of ROLE_KEYS) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(testnet[name] ?? "")) fail(`${name} in .env.testnet is missing or not a 32-byte hex key.`);
    fromFiles[name] = testnet[name];
  }
  if (new Set(ROLE_KEYS.map((n) => fromFiles[n].toLowerCase())).size !== ROLE_KEYS.length) fail("two of the role keys in .env.testnet are the same.");
  if (!/^https:\/\/\S+$/.test(testnet.RPC_URL ?? "")) fail("RPC_URL in .env.testnet must be your provider's https:// URL (DEPLOY.md, step 3).");
  fromFiles.RPC_URL = testnet.RPC_URL;
  fromFiles.STAFF_USERS = readStaffUsers(options.staffUsers, options.staffUsersGiven ? null : testnet.STAFF_USERS);

  const full = (name) => `${prefix}/${name}`;
  const exists = existingNames([...Object.keys(fromFiles), ...Object.keys(GENERATED)].map(full), region);

  const plan = [];
  for (const [name, value] of Object.entries(fromFiles)) plan.push({ name, value, action: exists.has(full(name)) ? "updated" : "created" });
  for (const [name, make] of Object.entries(GENERATED)) {
    if (options.rotate.includes(name)) plan.push({ name, value: make(), action: "rotated" });
    else if (!exists.has(full(name))) plan.push({ name, value: make(), action: "created (generated)" });
    else plan.push({ name, value: null, action: "kept (already set)" });
  }
  for (const item of plan) if (item.value !== null) checkValue(item.name, item.value);

  console.log(`Parameter Store ${prefix}/ in ${region}${options.dryRun ? " (dry run: nothing written)" : ""}:`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vanda-secrets-"));
  try {
    for (const item of plan) {
      if (item.value !== null && !options.dryRun) {
        const file = path.join(dir, "parameter.json");
        fs.writeFileSync(file, JSON.stringify({ Name: full(item.name), Value: item.value, Type: "SecureString", Overwrite: true, Tier: "Standard" }), { mode: 0o600 });
        try {
          aws(["ssm", "put-parameter", "--region", region, "--cli-input-json", `file://${file}`, "--query", "Version", "--output", "text"]);
        } finally {
          fs.rmSync(file, { force: true });
        }
      }
      console.log(`  ${item.name.padEnd(26)} ${options.dryRun && item.value !== null ? `would be ${item.action}` : item.action}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (!options.dryRun) console.log("\nNo value was shown. A running stack picks up changes at its next deploy: npm run aws:deploy");
  const dbRotated = options.rotate.filter((n) => NO_ROTATE.has(n));
  if (dbRotated.length && !options.dryRun) {
    console.log(`\nBefore that deploy, change ${dbRotated.join(", ")} inside Postgres too (DEPLOY-AWS.md, "Rotate secrets"), or the services cannot log in.`);
  }
}

main();
