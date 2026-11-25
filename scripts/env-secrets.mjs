/**
 * One file per environment, the same names in each: the names the services themselves read.
 *
 *   .env.local    npm run demo           the local chain (made on its first start)
 *   .env.testnet  npm run demo:testnet   this laptop on Base Sepolia (npm run keys:new makes it)
 *   .env.railway  the hosted copy        (npm run keys:new -- --file .env.railway; uploaded by npm run railway:vars)
 *
 * Each holds:
 *   chain          CHAIN_ID, RPC_URL, LOG_CHUNK_BLOCKS, LOW_GAS_WEI, ETHERSCAN_API_KEY   (not .env.local)
 *   signing keys   ADMIN_, MASTER_MINTER_, MINTER_, PAUSER_, COMPLIANCE_, ATTESTOR_PRIVATE_KEY (not .env.local)
 *   logins         STAFF_USERS (one line of JSON), PRESENTER_CODE
 *   secrets        BANK_API_KEY, BANK_WEBHOOK_SECRET, TRACKING_SECRET
 *
 * ensureSecrets() fills in whichever logins and secrets a file lacks, once, and keeps the rest, so the
 * logins, the presenter code and the links already handed out stay the same from run to run. Every
 * file is gitignored and mode 0600. Nothing here prints a value.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { readEnvFile } from "./env-file.mjs";

/** The three logins, the same in every environment; only the passwords differ, file by file. */
export const OFFICERS = [
  // Names that read true in Singapore: they show on every approval, "Treasury officer (Tan Wei Ming)".
  { username: "treasury", displayName: "Tan Wei Ming", roles: ["treasury"] },
  { username: "compliance", displayName: "Lim Hui Min", roles: ["compliance"] },
  { username: "admin", displayName: "Ong Jun Jie", roles: ["admin"] },
];

const hex = (bytes) => crypto.randomBytes(bytes).toString("hex");
const password = () => crypto.randomBytes(15).toString("base64url"); // 20 characters

/** What each generated name is made of. */
export const GENERATED = {
  STAFF_USERS: () => JSON.stringify(OFFICERS.map((o) => ({ ...o, password: password() }))),
  PRESENTER_CODE: () => hex(24),
  BANK_API_KEY: () => hex(32),
  BANK_WEBHOOK_SECRET: () => hex(32),
  TRACKING_SECRET: () => hex(32),
};

const SECTION = "# ───────────── Logins and service secrets (npm run demo / railway:vars fill these in once) ─────────────";

/** A value as one .env line: JSON goes in single quotes, which the reader takes literally. */
const line = (name, value) => `${name}=${/^[\[{]/.test(value) ? `'${value}'` : value}`;

/**
 * Sets `values` in an env file: an existing line is replaced where it stands, a new one is added
 * under the logins-and-secrets section. Everything else in the file is left as it is.
 */
export function setEnvValues(file, values) {
  let lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\n+$/, "").split("\n") : [];
  const added = [];
  for (const [name, value] of Object.entries(values)) {
    const at = lines.findIndex((l) => l.startsWith(`${name}=`));
    if (at >= 0) lines[at] = line(name, value);
    else added.push(line(name, value));
  }
  if (added.length) {
    if (!lines.includes(SECTION)) lines = [...lines, ...(lines.length ? [""] : []), SECTION];
    const end = lines.indexOf(SECTION) + 1;
    let after = end;
    while (after < lines.length && lines[after].trim() !== "" && !lines[after].startsWith("# ─")) after++;
    lines.splice(after, 0, ...added);
  }
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/**
 * The file's values, with any of GENERATED it lacks made now and written into it; `rotate` names
 * ones to make afresh even though they are there. Returns the values and which names were made.
 */
export function ensureSecrets(file, { rotate = [] } = {}) {
  const values = readEnvFile(file);
  const made = {};
  for (const [name, make] of Object.entries(GENERATED)) {
    if (!values[name] || rotate.includes(name)) made[name] = make();
  }
  if (Object.keys(made).length) setEnvValues(file, made);
  else if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  return { values: { ...values, ...made }, made: Object.keys(made) };
}

/** The standard layout: the same sections, in the same order, in every environment's file. */
const LAYOUT = [
  [
    "Chain",
    [
      ["CHAIN_ID", null],
      ["RPC_URL", "Your provider's HTTPS address for the chain. It holds a key: never share it."],
      ["ETHERSCAN_API_KEY", "Optional: publishes the contract's source on the explorer (npm run deploy:testnet)."],
      ["LOG_CHUNK_BLOCKS", "Free RPC plans (Alchemy's included) read chain logs 10 blocks at a time."],
      ["LOW_GAS_WEI", "A key below this balance shows as low in the console (0.00005 ETH, still dozens of transactions)."],
    ],
  ],
  [
    "Signing keys: one per duty on the contract (npm run keys:show prints their addresses)",
    [
      ["ADMIN_PRIVATE_KEY", null],
      ["MASTER_MINTER_PRIVATE_KEY", null],
      ["MINTER_PRIVATE_KEY", null],
      ["PAUSER_PRIVATE_KEY", null],
      ["COMPLIANCE_PRIVATE_KEY", null],
      ["ATTESTOR_PRIVATE_KEY", null],
    ],
  ],
  [
    "Logins: treasury, compliance and admin, and the presenter code that signs in as any of them",
    [
      ["STAFF_USERS", null],
      ["PRESENTER_CODE", null],
    ],
  ],
  [
    "Service secrets: shared by the issuer and the bank, and the key that signs tracking links",
    [
      ["BANK_API_KEY", null],
      ["BANK_WEBHOOK_SECRET", null],
      ["TRACKING_SECRET", null],
    ],
  ],
];

/**
 * Rewrites an env file in the standard layout, keeping every value it has (and any name the layout
 * does not know, at the end). `title` is the line at the top saying which environment it is.
 */
export function writeStandard(file, title, extra = {}) {
  const values = { ...readEnvFile(file), ...extra };
  const known = new Set(LAYOUT.flatMap(([, names]) => names.map(([n]) => n)));
  const out = [`# ${title}`, "# SECRET: never commit or share this file. Every value here is read by the services under this exact name."];
  for (const [heading, names] of LAYOUT) {
    const present = names.filter(([n]) => values[n] !== undefined);
    if (present.length === 0) continue;
    out.push("", `# ───────────── ${heading} ─────────────`);
    for (const [name, note] of present) {
      if (note) out.push(`# ${note}`);
      out.push(line(name, values[name]));
    }
  }
  const others = Object.keys(values).filter((n) => !known.has(n));
  if (others.length) {
    out.push("", "# ───────────── Other settings ─────────────");
    for (const n of others) out.push(line(n, values[n]));
  }
  fs.writeFileSync(file, out.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** STAFF_USERS as the list it is, checked enough to start with. */
export function staffUsersOf(values, file) {
  try {
    const users = JSON.parse(values.STAFF_USERS ?? "");
    if (Array.isArray(users) && users.length > 0) return users;
  } catch {
    /* reported below */
  }
  throw new Error(`STAFF_USERS in ${file} is not a JSON list of logins.`);
}
