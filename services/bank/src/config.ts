import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required. Start the stack with "npm run demo" at the project root, or set it yourself.`);
  }
  return value;
}

function boolEnv(name: string): boolean {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative whole number, got "${raw}".`);
  return value;
}

const hosted = boolEnv("HOSTED");

export const config = {
  port: Number(process.env.PORT ?? 4100),
  host: process.env.HOST ?? (hosted ? "0.0.0.0" : "localhost"),
  hosted,
  trustProxy: boolEnv("TRUST_PROXY") || hosted,
  /** Browser origins allowed to call the customer-side API. Locally, any localhost origin is allowed too. */
  corsOrigins: (process.env.CORS_ORIGINS || (process.env.PUBLIC_WEB_URL ? new URL(process.env.PUBLIC_WEB_URL).origin : ""))
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  /** Test money one account may draw from the sandbox per rolling 24 hours. Default S$1,000,000. */
  sandboxFundDailyLimitCents: intEnv("SANDBOX_FUND_DAILY_LIMIT_CENTS", 100_000_000),
  bankName: process.env.BANK_NAME ?? "Sandbox Reserve Bank",
  /** Shared with the issuer: authenticates issuer-side calls. */
  apiKey: required("BANK_API_KEY"),
  /** Shared with the issuer: signs webhooks. */
  webhookSecret: required("BANK_WEBHOOK_SECRET"),
  databaseUrl: process.env.DATABASE_URL || undefined,
  dataDir: path.resolve(process.env.BANK_DATA_DIR ?? path.join(here, "../data")),
  migrationsDir: path.join(here, "migrations"),
  /** Upper bound for a single movement, to stay far inside safe-integer range. */
  maxAmountCents: 1_000_000_000_000,
  webhook: {
    timeoutMs: 10_000,
    baseBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    pollMs: 1_000,
  },
};

export type BankConfig = typeof config;
