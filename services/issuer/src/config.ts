import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi } from "viem";
import type { SandboxLimits, StaffRole } from "../../../shared/api-v1.ts";
import type { Approver, Hex, RoleAddresses } from "../../../shared/types.ts";
import { LOCAL_CHAIN_ID } from "./keys.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "../../..");

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required. Start the stack with "npm run demo" at the project root, or set it yourself.`);
  }
  return value;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative whole number, got "${raw}".`);
  return value;
}

function floatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}".`);
  return value;
}

function boolEnv(name: string): boolean {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function urlEnv(name: string, fallback: string): string {
  const raw = (process.env[name] || fallback).replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http(s)");
  } catch {
    throw new Error(`${name} must be an http(s) URL, got "${raw}".`);
  }
  return raw;
}

const isLocalHostname = (hostname: string) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);

export interface TokenConfig {
  issuerName: string;
  coinName: string;
  name: string;
  symbol: string;
  decimals: number;
  currency: "SGD";
}

export interface Deployment {
  chainId: number;
  address: Hex;
  deploymentBlock: number;
  roles: RoleAddresses;
  abi: Abi;
}

interface KnownChain {
  name: string;
  explorerTxUrl: string | null;
  explorerAddressUrl: string | null;
  blockTimeSeconds: number;
  /** A public network: confirmations default to 2 and gas balances are watched. */
  isPublic: boolean;
}

/**
 * Base Sepolia seals a block every 0.2 seconds (measured on 25 Nov 2026: 3,000 blocks in 600 s of block
 * timestamps). BLOCK_TIME_SECONDS overrides the figure, and nothing below depends on it being exact:
 * the watcher reads whatever blocks the RPC reports and throttles `chain.block` to one per 2 s at most,
 * and under 2 s the blocks strip says it shows a sample.
 */
const KNOWN_CHAINS: Record<number, KnownChain> = {
  31337: { name: "Hardhat local devnet", explorerTxUrl: null, explorerAddressUrl: null, blockTimeSeconds: 2, isPublic: false },
  11155111: {
    name: "Sepolia testnet",
    explorerTxUrl: "https://sepolia.etherscan.io/tx/",
    explorerAddressUrl: "https://sepolia.etherscan.io/address/",
    blockTimeSeconds: 12,
    isPublic: true,
  },
  84532: {
    name: "Base Sepolia",
    explorerTxUrl: "https://sepolia.basescan.org/tx/",
    explorerAddressUrl: "https://sepolia.basescan.org/address/",
    blockTimeSeconds: 0.2,
    isPublic: true,
  },
  421614: {
    name: "Arbitrum Sepolia testnet",
    explorerTxUrl: "https://sepolia.arbiscan.io/tx/",
    explorerAddressUrl: "https://sepolia.arbiscan.io/address/",
    blockTimeSeconds: 1,
    isPublic: true,
  },
  80002: {
    name: "Polygon Amoy testnet",
    explorerTxUrl: "https://amoy.polygonscan.com/tx/",
    explorerAddressUrl: "https://amoy.polygonscan.com/address/",
    blockTimeSeconds: 2,
    isPublic: true,
  },
};

export interface StaffUserConfig {
  id: string;
  username: string;
  displayName: string;
  roles: StaffRole[];
  password: string;
}

const STAFF_ROLES: StaffRole[] = ["treasury", "compliance", "admin"];

/**
 * STAFF_USERS: JSON array of { username, displayName, roles, password }. The variable is removed from
 * the process environment once read, so it is not inherited or dumped later. Passwords are hashed
 * with scrypt at startup (auth.ts) and never logged.
 */
function loadStaffUsers(hosted: boolean): StaffUserConfig[] {
  const raw = process.env.STAFF_USERS;
  delete process.env.STAFF_USERS;
  if (!raw) {
    if (hosted) throw new Error("STAFF_USERS is required in hosted mode: officers and admins need real logins.");
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("STAFF_USERS must be a JSON array of { username, displayName, roles, password }.");
  }
  if (!Array.isArray(parsed)) throw new Error("STAFF_USERS must be a JSON array.");
  const users: StaffUserConfig[] = [];
  const seen = new Set<string>();
  for (const entry of parsed as Record<string, unknown>[]) {
    const username = String(entry?.username ?? "").trim().toLowerCase();
    const displayName = String(entry?.displayName ?? "").trim();
    const password = typeof entry?.password === "string" ? entry.password : "";
    const roles = Array.isArray(entry?.roles) ? (entry.roles as unknown[]).map(String) : [];
    if (!/^[a-z0-9._-]{2,40}$/.test(username)) throw new Error(`STAFF_USERS: invalid username "${username}".`);
    if (seen.has(username)) throw new Error(`STAFF_USERS: username "${username}" appears twice.`);
    seen.add(username);
    if (!displayName) throw new Error(`STAFF_USERS: user "${username}" needs a displayName.`);
    if (roles.length === 0 || roles.some((r) => !STAFF_ROLES.includes(r as StaffRole))) {
      throw new Error(`STAFF_USERS: user "${username}" needs roles from ${STAFF_ROLES.join(", ")}.`);
    }
    const minLength = hosted ? 12 : 8;
    if (password.length < minLength) {
      throw new Error(`STAFF_USERS: the password of "${username}" must be at least ${minLength} characters.`);
    }
    users.push({ id: `staff_${username}`, username, displayName, roles: [...new Set(roles)] as StaffRole[], password });
  }
  return users;
}

function loadApprovers(presenterMode: boolean): { approvers: Approver[]; tokens: Map<string, string> } {
  const approvers: Approver[] = process.env.APPROVERS
    ? (JSON.parse(process.env.APPROVERS) as Approver[])
    : [
        { id: "treasury", label: "Treasury officer" },
        { id: "compliance", label: "Compliance officer" },
      ];
  if (approvers.length < 2) throw new Error("At least two approvers are needed for dual approval.");
  for (const approver of approvers) {
    // Staff roles double as approver ids, so an approver must be one of the officer roles.
    if (approver.id !== "treasury" && approver.id !== "compliance") {
      throw new Error(`APPROVERS: approver id "${approver.id}" must be "treasury" or "compliance" (the officer roles).`);
    }
  }

  const tokens = new Map<string, string>();
  if (!presenterMode) return { approvers, tokens };

  // Presenter mode only: JSON object mapping approver id to that approver's secret token.
  const rawTokens = JSON.parse(required("APPROVER_TOKENS")) as Record<string, unknown>;
  for (const approver of approvers) {
    const token = rawTokens[approver.id];
    if (typeof token !== "string" || token.length < 16) {
      throw new Error(`APPROVER_TOKENS must contain a token of at least 16 characters for approver "${approver.id}".`);
    }
    tokens.set(approver.id, token);
  }
  if (new Set(tokens.values()).size !== tokens.size) throw new Error("Every approver needs a different token.");
  return { approvers, tokens };
}

export function loadConfig() {
  const token = JSON.parse(fs.readFileSync(path.join(projectRoot, "config/token.json"), "utf8")) as TokenConfig;
  if (token.decimals !== 6) throw new Error("config/token.json: decimals must be 6.");

  /* ───── Mode ───── */
  const port = intEnv("PORT", 4000);
  const publicWebUrl = urlEnv("PUBLIC_WEB_URL", "http://localhost:5173");
  const publicIssuerUrl = urlEnv("PUBLIC_ISSUER_URL", `http://localhost:${port}`);
  // Hosted when said so, or when the web app is served from anywhere but this machine.
  const hosted = boolEnv("HOSTED") || !isLocalHostname(new URL(publicWebUrl).hostname);
  const presenterMode = boolEnv("DEMO_PRESENTER_MODE");
  if (hosted && presenterMode && !boolEnv("ALLOW_PRESENTER_MODE_HOSTED")) {
    throw new Error(
      "Refusing to start: DEMO_PRESENTER_MODE=1 on a hosted deployment would let anyone approve mints and use the controls. Turn it off, or set ALLOW_PRESENTER_MODE_HOSTED=1 if you really mean it.",
    );
  }
  const trackingSecret = required("TRACKING_SECRET");
  if (trackingSecret.length < (hosted ? 32 : 16)) {
    throw new Error(`TRACKING_SECRET must be at least ${hosted ? 32 : 16} characters.`);
  }

  /* ───── Chain ───── */
  const chainId = intEnv("CHAIN_ID", LOCAL_CHAIN_ID);
  const isLocalDevnet = chainId === LOCAL_CHAIN_ID;
  const rpcUrl = process.env.RPC_URL || "http://127.0.0.1:8545";
  if (!isLocalDevnet && !process.env.RPC_URL) throw new Error(`CHAIN_ID is ${chainId}: RPC_URL must be set as well.`);
  const known = KNOWN_CHAINS[chainId];
  const confirmations = Math.max(1, intEnv("CONFIRMATIONS", isLocalDevnet ? 1 : 2));
  const blockTimeSeconds = floatEnv("BLOCK_TIME_SECONDS", known?.blockTimeSeconds ?? 12);
  const publicRpcUrl = process.env.PUBLIC_RPC_URL || rpcUrl;
  const logChunkBlocks = Math.max(1, intEnv("LOG_CHUNK_BLOCKS", isLocalDevnet ? 5_000 : 500));
  // The chain watcher reads every block, all day. On a public chain it reads from the free public node
  // (the one browsers use) rather than the RPC provider, whose free plan would be spent on that alone:
  // on Base Sepolia, 5 blocks a second at 10 blocks per eth_getLogs is 43,200 calls a day.
  const watchRpcUrl = isLocalDevnet ? rpcUrl : process.env.WATCH_RPC_URL ? urlEnv("WATCH_RPC_URL", "") : publicRpcUrl;
  // 200 is the range the public Base node accepts per eth_getLogs (measured 29 Nov 2026).
  const watchLogChunkBlocks = Math.max(1, intEnv("WATCH_LOG_CHUNK_BLOCKS", watchRpcUrl === rpcUrl ? logChunkBlocks : 200));

  const deploymentFile = path.resolve(
    process.env.DEPLOYMENT_FILE ?? path.join(projectRoot, "contracts/deployments", `${chainId}.json`),
  );
  if (!fs.existsSync(deploymentFile)) {
    throw new Error(`No deployment found at ${deploymentFile}. Deploy the contract first (contracts: npm run deploy:local).`);
  }
  const deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8")) as Deployment;
  if (deployment.chainId !== chainId) {
    throw new Error(`Deployment file is for chain ${deployment.chainId}, but CHAIN_ID is ${chainId}.`);
  }

  const dataDir = path.resolve(process.env.ISSUER_DATA_DIR ?? path.join(here, "../data"));
  const bankUrl = (process.env.BANK_URL ?? "http://localhost:4100").replace(/\/$/, "");
  const { approvers, tokens: approverTokens } = loadApprovers(presenterMode);
  const adminToken = presenterMode ? required("ADMIN_TOKEN") : null;
  if (adminToken !== null && adminToken.length < 16) throw new Error("ADMIN_TOKEN must be at least 16 characters.");
  // One secret that stands in for every staff password, for whoever presents the demo (presenter.ts). Off unless set.
  const presenterCode = process.env.PRESENTER_CODE?.trim() || null;
  if (presenterCode !== null && presenterCode.length < 24) {
    throw new Error("PRESENTER_CODE must be at least 24 characters: it signs in as any staff user. Make one with: openssl rand -hex 24");
  }

  const policy = {
    dualApprovalThresholdCents: intEnv("DUAL_APPROVAL_THRESHOLD_CENTS", 1_000_000), // S$10,000
    minMintCents: intEnv("MIN_MINT_CENTS", 1_000), // S$10
    maxMintCents: intEnv("MAX_MINT_CENTS", 100_000_000), // S$1,000,000
    autoApproveMaxCents: intEnv("AUTO_APPROVE_MAX_CENTS", 100_000), // S$1,000
    redemptionApprovalThresholdCents: intEnv("REDEMPTION_APPROVAL_THRESHOLD_CENTS", 1_000_000), // S$10,000
    redemptionApproverId: process.env.REDEMPTION_APPROVER_ID || "treasury",
    mintIntentTtlSeconds: Math.max(1, intEnv("MINT_INTENT_TTL_SECONDS", 86_400)), // 24h
    approvers,
  };
  if (policy.autoApproveMaxCents > policy.dualApprovalThresholdCents) {
    throw new Error("AUTO_APPROVE_MAX_CENTS may not exceed DUAL_APPROVAL_THRESHOLD_CENTS: the policy rule must never replace two officers.");
  }
  if (!approvers.some((a) => a.id === policy.redemptionApproverId)) {
    throw new Error(`REDEMPTION_APPROVER_ID "${policy.redemptionApproverId}" is not one of the approvers.`);
  }

  const sandboxLimits: SandboxLimits = {
    maxOutstandingCents: intEnv("SANDBOX_MAX_OUTSTANDING_CENTS", 100_000_000), // S$1,000,000
    maxFlowsPerDay: intEnv("SANDBOX_MAX_FLOWS_PER_DAY", 50),
  };

  const corsOrigins = (process.env.CORS_ORIGINS ?? new URL(publicWebUrl).origin)
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  return {
    projectRoot,
    port,
    host: process.env.HOST || (hosted ? "0.0.0.0" : "localhost"),
    hosted,
    presenterMode,
    trustProxy: boolEnv("TRUST_PROXY") || hosted,
    publicWebUrl,
    publicIssuerUrl,
    trackingSecret,
    /** Allowed browser origins. On a local run, any localhost origin is allowed as well. */
    corsOrigins,
    token,
    deployment,
    chain: {
      id: chainId,
      name: process.env.CHAIN_NAME || known?.name || `Chain ${chainId}`,
      rpcUrl,
      /** Handed to the browser for direct chain reads. */
      publicRpcUrl,
      /** Where the chain watcher reads blocks and logs; `rpcUrl` stands in when it fails. */
      watchRpcUrl,
      /** Largest eth_getLogs block range asked of `watchRpcUrl`; halved automatically when it refuses. */
      watchLogChunkBlocks,
      isLocalDevnet,
      isKnownPublicChain: known?.isPublic ?? false,
      blockTimeSeconds,
      confirmations,
      explorerTxUrl: process.env.EXPLORER_TX_URL || known?.explorerTxUrl || null,
      explorerAddressUrl: process.env.EXPLORER_ADDRESS_URL || known?.explorerAddressUrl || null,
      /** How often to look for a new block. */
      pollMs: intEnv("CHAIN_POLL_MS", isLocalDevnet ? 250 : 2000),
      /** Largest eth_getLogs block range asked of `rpcUrl`; halved automatically when a provider refuses. */
      logChunkBlocks,
      /** Fixed gas limit for the deliberately failing guard transaction, which cannot be estimated. */
      guardGasLimit: 300_000n,
      receiptTimeoutMs: intEnv("RECEIPT_TIMEOUT_MS", 180_000),
      /** A signing key below this balance is reported as low (public chains only). Default 0.005 ETH. */
      lowGasWei: BigInt(process.env.LOW_GAS_WEI || "5000000000000000"),
    },
    bank: {
      name: process.env.BANK_NAME || "Sandbox Reserve Bank",
      baseUrl: bankUrl,
      /** Handed to the browser and to partners, who act as the bank's customers. */
      publicBaseUrl: (process.env.PUBLIC_BANK_URL ?? bankUrl).replace(/\/$/, ""),
      apiKey: required("BANK_API_KEY"),
      webhookSecret: required("BANK_WEBHOOK_SECRET"),
      /** Where the bank should deliver webhooks for the trust account. */
      webhookUrl: process.env.ISSUER_WEBHOOK_URL ?? `http://localhost:${port}/webhooks/bank`,
      webhookToleranceSeconds: intEnv("WEBHOOK_TOLERANCE_SECONDS", 300),
      trustAccountOwnerName: `${token.issuerName} - ${token.symbol} reserve trust account`,
    },
    policy,
    sandboxLimits,
    approverTokens,
    adminToken,
    presenterCode,
    staffUsers: loadStaffUsers(hosted),
    sessionTtlMs: intEnv("SESSION_TTL_HOURS", 12) * 3_600_000,
    partnerWebhooks: {
      /** Off by default: endpoints resolving to private, loopback or link-local addresses are refused. */
      allowPrivate: boolEnv("ALLOW_PRIVATE_WEBHOOKS"),
      timeoutMs: 10_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 60_000,
      maxAttempts: 12,
      pollMs: 1_000,
    },
    rateLimits: {
      perKeyPerMinute: intEnv("RATE_LIMIT_PER_KEY_PER_MINUTE", 600),
      perIpPerMinute: intEnv("RATE_LIMIT_PER_IP_PER_MINUTE", 1_200),
      loginPerIpPerMinute: intEnv("RATE_LIMIT_LOGIN_PER_IP_PER_MINUTE", 20),
      /** Unauthenticated showroom writes (/api/customers, /api/redemptions) per IP. */
      publicWritesPerIpPerMinute: intEnv("RATE_LIMIT_PUBLIC_WRITES_PER_IP_PER_MINUTE", 120),
      /** New guided-demo stories (story.ts) per IP: each one spends a little of the issuer's gas. */
      storiesPerIpPerMinute: intEnv("RATE_LIMIT_STORIES_PER_IP_PER_MINUTE", 6),
      /** The unbacked-mint guard from one story: a real (refused) transaction each time. */
      storyGuardsPerMinute: intEnv("RATE_LIMIT_STORY_GUARDS_PER_MINUTE", 3),
    },
    databaseUrl: process.env.DATABASE_URL || undefined,
    dataDir,
    migrationsDir: path.join(here, "migrations"),
    sanctions: {
      listName: "OFAC SDN",
      /** Tried in order. The second is the service treasury.gov redirects to. */
      sources: (
        process.env.SANCTIONS_SOURCES ??
        "https://www.treasury.gov/ofac/downloads/,https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/"
      )
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      cacheDir: path.resolve(process.env.SANCTIONS_CACHE_DIR ?? path.join(dataDir, "sanctions")),
      refreshAfterMs: intEnv("SANCTIONS_REFRESH_HOURS", 24) * 3_600_000,
      /** A list older than this is treated as not loaded (fail closed). */
      maxAgeMs: intEnv("SANCTIONS_MAX_AGE_HOURS", 168) * 3_600_000,
      /** Name-match score (0-100) at or above which a customer is blocked. */
      nameThresholdPercent: intEnv("SANCTIONS_NAME_THRESHOLD_PERCENT", 90),
      downloadTimeoutMs: 60_000,
    },
    sweepMs: intEnv("SWEEP_MS", 3_000),
    /**
     * How often the safety net compares the on-chain reserve figure with the bank (one eth_call each
     * time). Every sweep on the local chain; once a minute elsewhere, where each call counts against
     * the RPC plan. Cash leaving the trust account lowers the figure at once either way.
     */
    attestationWatchdogMs: intEnv("ATTESTATION_WATCHDOG_SECONDS", isLocalDevnet ? 0 : 60) * 1000,
    /** Optional: log each signing key's gas balance as JSON at this interval, for a log metric filter. 0 = off. */
    gasMetricIntervalMs: intEnv("GAS_METRIC_INTERVAL_SECONDS", 0) * 1000,
    recentEventsLimit: 200,
    ledgerEntriesLimit: 50,
  };
}

export type IssuerConfig = ReturnType<typeof loadConfig>;
