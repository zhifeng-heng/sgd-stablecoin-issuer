#!/usr/bin/env node
/**
 * Reads Terraform outputs of infra/terraform/envs/sandbox, for the scripts in scripts/aws.
 *
 *   node scripts/aws/tf-output.mjs region            -> ap-southeast-1
 *   node scripts/aws/tf-output.mjs hostnames api     -> api.sandbox.example.com
 *
 * Also importable: import { tfOutputs } from "./tf-output.mjs".
 * TF=tofu uses OpenTofu instead of Terraform; TF_ENV_DIR points at another root.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const envDir = process.env.TF_ENV_DIR ?? path.join(root, "infra", "terraform", "envs", "sandbox");

export function tfOutputs() {
  const tf = process.env.TF || "terraform";
  const result = spawnSync(tf, [`-chdir=${envDir}`, "output", "-no-color", "-json"], { encoding: "utf8" });
  if (result.error) throw new Error(`could not run ${tf}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${tf} output failed: ${result.stderr.trim()}`);
  const outputs = JSON.parse(result.stdout || "{}");
  if (Object.keys(outputs).length === 0) {
    throw new Error(`no Terraform outputs in ${path.relative(root, envDir)}: run terraform apply there first (DEPLOY-AWS.md, step 5).`);
  }
  return Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, v.value]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [name, key] = process.argv.slice(2);
    let value = tfOutputs()[name];
    if (key !== undefined) value = value?.[key];
    if (value === undefined || value === null) throw new Error(`no Terraform output ${name}${key ? `.${key}` : ""}`);
    console.log(typeof value === "object" ? JSON.stringify(value) : String(value));
  } catch (error) {
    console.error(`tf-output: ${error.message}`);
    process.exit(1);
  }
}
