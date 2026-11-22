#!/usr/bin/env node
/**
 * npm run aws:create-partner -- --name "Example Pte Ltd" --country SG [--wallet 0x...]
 *
 * Thin wrapper around scripts/partner-create.mjs, pointed at the hosted issuer
 * (https://<api host> from Terraform) and logged in as the first admin in .staff-users.json
 * (--staff-users FILE for another file). The password reaches the child process through its
 * environment, never the command line. Every other argument is passed on unchanged.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { root, tfOutputs } from "./tf-output.mjs";

function fail(message) {
  console.error(`create-partner: ${message}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
let staffFile = path.join(root, ".staff-users.json");
const passOn = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--staff-users") staffFile = path.resolve(argv[++i]);
  else if (argv[i].startsWith("--staff-users=")) staffFile = path.resolve(argv[i].slice("--staff-users=".length));
  else passOn.push(argv[i]);
}

if (!fs.existsSync(staffFile)) fail(`${path.relative(root, staffFile)} not found (the same file put-secrets uploaded).`);
const admin = JSON.parse(fs.readFileSync(staffFile, "utf8")).find((u) => Array.isArray(u.roles) && u.roles.includes("admin"));
if (!admin) fail("no user with the admin role in the staff users file.");

let api;
try {
  api = tfOutputs().hostnames.api;
} catch (error) {
  fail(error.message);
}

const result = spawnSync(process.execPath, [path.join(root, "scripts", "partner-create.mjs"), ...passOn], {
  stdio: "inherit",
  env: { ...process.env, ISSUER_URL: `https://${api}`, ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password },
});
process.exit(result.status ?? 1);
