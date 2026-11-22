#!/usr/bin/env node
/**
 * Installs every package (each has its own package.json and node_modules; no workspaces),
 * then compiles the contract so the first demo run does not have to.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, cwd) {
  console.log(`\n> ${path.relative(root, cwd) || "."}: ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`\nSetup failed in ${path.relative(root, cwd)}.`);
    process.exit(result.status ?? 1);
  }
}

// Everything by default; name packages on the command line to install only those
// (e.g. `node scripts/setup.mjs contracts services/issuer`).
const all = ["contracts", "services/bank", "services/issuer"];
if (fs.existsSync(path.join(root, "web", "package.json"))) all.push("web");
const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !all.includes(name));
if (unknown.length) {
  console.error(`Unknown package(s): ${unknown.join(", ")}. Choose from: ${all.join(", ")}.`);
  process.exit(1);
}
const packages = requested.length ? requested : all;

for (const pkg of packages) {
  const cwd = path.join(root, pkg);
  // `npm ci` reproduces the lockfile exactly; fall back to `npm install` where there is none yet.
  run("npm", [fs.existsSync(path.join(cwd, "package-lock.json")) ? "ci" : "install"], cwd);
}

if (packages.includes("contracts")) {
  run(path.join(root, "contracts", "node_modules", ".bin", "hardhat"), ["compile"], path.join(root, "contracts"));
}

console.log('\nSetup complete. Start the stack with "npm run demo".');
