/**
 * The partner API reference: an OpenAPI 3.1 document generated from the zod schemas in schemas.ts
 * (z.toJSONSchema), and a readable HTML page rendered from the same route table. Served at
 * /v1/openapi.json and /v1/docs, without authentication. The examples are documentation only.
 */
import { z } from "zod";
import type { IssuerConfig } from "./config.ts";
import * as S from "./schemas.ts";

type Auth = "apiKey" | "none" | "tracking";
interface Param {
  name: string;
  in: "path" | "query" | "header";
  description: string;
  required?: boolean;
  schema: Record<string, unknown>;
  example?: unknown;
}
interface Route {
  method: "get" | "post" | "delete";
  path: string; // OpenAPI form, e.g. /v1/mints/{id}
  summary: string;
  description: string;
  auth: Auth;
  params?: Param[];
  body?: z.ZodType;
  bodyExample?: unknown;
  success: { status: number; description: string; schema: Record<string, unknown>; example?: unknown; contentType?: string };
  errors: string[];
  idempotent?: boolean;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });
const arr = (items: unknown) => ({ type: "array", items });
const idParam = (what: string): Param => ({ name: "id", in: "path", required: true, description: `The ${what} id`, schema: { type: "string" } });
const limitParam: Param = { name: "limit", in: "query", description: "Most recent first, at most this many (1-200, default 50)", schema: { type: "integer", minimum: 1, maximum: 200 } };
const tokenParam: Param = { name: "t", in: "query", required: true, description: "The access token from the flow's trackingUrl", schema: { type: "string" } };
const sinceParam: Param = { name: "since", in: "query", description: "Replay persisted events with seq greater than this first", schema: { type: "integer", minimum: 0 } };
const idemHeader: Param = {
  name: "Idempotency-Key",
  in: "header",
  description: "Optional. A repeat with the same key and body returns the first response; the same key with a different body is 409 idempotency_conflict.",
  schema: { type: "string", maxLength: 255 },
  example: "order-2026-0001",
};

const AUTH_ERRORS = ["unauthorized", "rate_limited"];

const exampleWallet = {
  address: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
  label: "Treasury wallet",
  status: "active",
  screening: {
    checkedAt: "2026-11-20T09:00:00.000Z",
    list: "OFAC SDN",
    listEntryCount: 19_612,
    cryptoAddressCount: 126,
    nameChecked: "Harbourfront Provisions Pte Ltd",
    nameHits: [],
    walletChecked: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
    walletHit: false,
    walletListedName: null,
    outcome: "clear",
  },
  createdAt: "2026-11-20T09:00:00.000Z",
};
const exampleMint = {
  id: "mint_3f9a1c2b7d4e6f80",
  customerId: "cus_51c0a9e2b3d4f617",
  amountCents: 50_000,
  status: "awaiting_funds",
  bankTxnId: null,
  requestedAmountCents: 50_000,
  walletAddress: exampleWallet.address,
  reference: "VSGD-7K2M9QX4TB",
  expiresAt: "2026-11-21T09:00:00.000Z",
  approvalMode: null,
  trackingUrl: "https://app.example.com/flows/mint_3f9a1c2b7d4e6f80?t=…",
  checks: [],
  requiredApprovals: 0,
  approvals: [],
  attestationTxHash: null,
  mintTxHash: null,
  mintBlockNumber: null,
  failureReason: null,
  createdAt: "2026-11-20T09:00:00.000Z",
  completedAt: null,
  depositInstructions: {
    bankName: "Sandbox Reserve Bank",
    bankBaseUrl: "https://bank.example.com",
    virtualAccountNumber: "912345678901",
    reference: "VSGD-7K2M9QX4TB",
    amountCents: 50_000,
    expiresAt: "2026-11-21T09:00:00.000Z",
  },
};
const examplePermit = { deadline: 1_795_000_000, v: 27, r: `0x${"a1".repeat(32)}`, s: `0x${"b2".repeat(32)}` };
const exampleRedemption = {
  id: "redeem_9b8c7d6e5f4a3b21",
  customerId: "cus_51c0a9e2b3d4f617",
  amountCents: 30_000,
  status: "requested",
  collectTxHash: null,
  walletAddress: exampleWallet.address,
  payoutAccountId: "acc_0f1e2d3c4b5a69788",
  requiredApprovals: 0,
  approvals: [],
  returnTxHash: null,
  trackingUrl: "https://app.example.com/flows/redeem_9b8c7d6e5f4a3b21?t=…",
  burnTxHash: null,
  burnBlockNumber: null,
  bankTxnId: null,
  failureReason: null,
  createdAt: "2026-11-20T09:05:00.000Z",
  completedAt: null,
};

export const ROUTES: Route[] = [
  {
    method: "get",
    path: "/v1/partner",
    summary: "Your partner record",
    description: "Name, status, wallets, your own bank account at the sandbox bank, the standing virtual account, and your sandbox limits.",
    auth: "apiKey",
    success: { status: 200, description: "The partner", schema: obj({ partner: ref("Partner") }) },
    errors: AUTH_ERRORS,
  },
  {
    method: "post",
    path: "/v1/wallets",
    summary: "Register a wallet",
    description: "Screens the address against the OFAC SDN list before answering. Only `active` wallets can receive mints or redeem; a listed address is stored as `blocked`. Fails closed (503) while the list is not loaded.",
    auth: "apiKey",
    params: [idemHeader],
    body: S.createWalletBody,
    bodyExample: { address: exampleWallet.address, label: "Treasury wallet" },
    success: { status: 201, description: "Registered and screened", schema: obj({ wallet: ref("PartnerWallet") }), example: { wallet: exampleWallet } },
    errors: [...AUTH_ERRORS, "invalid_request", "invalid_wallet_address", "wallet_already_registered", "sanctions_list_unavailable", "forbidden", "idempotency_conflict"],
    idempotent: true,
  },
  {
    method: "get",
    path: "/v1/wallets",
    summary: "List your wallets",
    description: "Every wallet you registered, oldest first, with its screening result.",
    auth: "apiKey",
    success: { status: 200, description: "Wallets", schema: obj({ wallets: arr(ref("PartnerWallet")) }), example: { wallets: [exampleWallet] } },
    errors: AUTH_ERRORS,
  },
  {
    method: "post",
    path: "/v1/mints",
    summary: "Create a mint intent",
    description:
      "Returns deposit instructions: your standing virtual account and a unique payment reference. Send the money by bank transfer quoting that reference before `expiresAt`. What arrives is what is minted (within limits). At or below the policy threshold the mint is approved by rule; above it, by one officer; above the dual threshold, by two different officers. A payment quoting an unknown or expired reference is sent back.",
    auth: "apiKey",
    params: [idemHeader],
    body: S.createMintBody,
    bodyExample: { amountCents: 50_000, walletAddress: exampleWallet.address },
    success: { status: 201, description: "Intent created, awaiting funds", schema: obj({ mint: ref("MintView") }), example: { mint: exampleMint } },
    errors: [...AUTH_ERRORS, "invalid_request", "wallet_not_registered", "wallet_not_active", "limit_exceeded", "sanctions_list_unavailable", "forbidden", "idempotency_conflict"],
    idempotent: true,
  },
  {
    method: "get",
    path: "/v1/mints",
    summary: "List your mints",
    description: "Newest first. Includes mints that started from a plain deposit to your standing virtual account.",
    auth: "apiKey",
    params: [limitParam, { name: "status", in: "query", description: "Only mints in this status", schema: { type: "string" } }],
    success: { status: 200, description: "Mints", schema: obj({ mints: arr(ref("MintView")) }), example: { mints: [exampleMint] } },
    errors: [...AUTH_ERRORS, "invalid_request"],
  },
  {
    method: "get",
    path: "/v1/mints/{id}",
    summary: "One mint",
    description: "404 for an id that is not yours.",
    auth: "apiKey",
    params: [idParam("mint")],
    success: { status: 200, description: "The mint", schema: obj({ mint: ref("MintView") }), example: { mint: exampleMint } },
    errors: [...AUTH_ERRORS, "not_found"],
  },
  {
    method: "post",
    path: "/v1/redemptions",
    summary: "Redeem coins for cash",
    description:
      "Sign an EIP-2612 permit in the wallet: domain { name: token.name, version: \"1\", chainId, verifyingContract: token.address }, spender = permitSpender, value = amountCents × 10,000, the wallet's current nonce. The permit is checked before acceptance, then the coins are collected at once and held by the issuer. Above the redemption threshold the treasury officer approves (burn and pay out) or rejects (coins sent back). The cash goes to your bank account.",
    auth: "apiKey",
    params: [idemHeader],
    body: S.createRedemptionV1Body,
    bodyExample: { walletAddress: exampleWallet.address, amountCents: 30_000, permit: examplePermit },
    success: { status: 201, description: "Accepted", schema: obj({ redemption: ref("Redemption") }), example: { redemption: exampleRedemption } },
    errors: [
      ...AUTH_ERRORS,
      "invalid_request",
      "wallet_not_registered",
      "wallet_not_active",
      "wallet_frozen",
      "insufficient_token_balance",
      "permit_expired",
      "permit_invalid",
      "limit_exceeded",
      "sanctions_list_unavailable",
      "idempotency_conflict",
    ],
    idempotent: true,
  },
  {
    method: "get",
    path: "/v1/redemptions",
    summary: "List your redemptions",
    description: "Newest first.",
    auth: "apiKey",
    params: [limitParam, { name: "status", in: "query", description: "Only redemptions in this status", schema: { type: "string" } }],
    success: { status: 200, description: "Redemptions", schema: obj({ redemptions: arr(ref("Redemption")) }), example: { redemptions: [exampleRedemption] } },
    errors: [...AUTH_ERRORS, "invalid_request"],
  },
  {
    method: "get",
    path: "/v1/redemptions/{id}",
    summary: "One redemption",
    description: "404 for an id that is not yours.",
    auth: "apiKey",
    params: [idParam("redemption")],
    success: { status: 200, description: "The redemption", schema: obj({ redemption: ref("Redemption") }), example: { redemption: exampleRedemption } },
    errors: [...AUTH_ERRORS, "not_found"],
  },
  {
    method: "get",
    path: "/v1/balances",
    summary: "Coin balances of your wallets",
    description: "Read from the chain at the moment of the call, with each wallet's frozen flag.",
    auth: "apiKey",
    success: {
      status: 200,
      description: "Balances",
      schema: obj({ wallets: arr(obj({ address: { type: "string" }, balanceCents: { type: "integer" }, frozen: { type: "boolean" } })) }),
      example: { wallets: [{ address: exampleWallet.address, balanceCents: 50_000, frozen: false }] },
    },
    errors: [...AUTH_ERRORS, "chain_unavailable"],
  },
  {
    method: "post",
    path: "/v1/webhook-endpoints",
    summary: "Add a webhook endpoint",
    description:
      'We POST a WebhookPayload to it for every event of yours, signed: x-vanda-signature: v1=<hex HMAC-SHA256 of "${x-vanda-timestamp}.${rawBody}" with the secret>. Retried with backoff (1 s doubling to 60 s, at most 12 attempts) until a 2xx. URLs that resolve to private, loopback or link-local addresses are refused. The secret is shown once.',
    auth: "apiKey",
    params: [idemHeader],
    body: S.createWebhookEndpointBody,
    bodyExample: { url: "https://partner.example.com/vanda-webhooks" },
    success: {
      status: 201,
      description: "Created; keep the secret",
      schema: obj({ endpoint: ref("WebhookEndpoint"), secret: { type: "string" } }),
      example: { endpoint: { id: "whe_1a2b3c4d5e6f7081", url: "https://partner.example.com/vanda-webhooks", createdAt: "2026-11-20T09:00:00.000Z" }, secret: "whsec_…" },
    },
    errors: [...AUTH_ERRORS, "invalid_request", "unsafe_webhook_url", "limit_exceeded", "idempotency_conflict"],
    idempotent: true,
  },
  {
    method: "get",
    path: "/v1/webhook-endpoints",
    summary: "List webhook endpoints",
    description: "Endpoints that are not deleted.",
    auth: "apiKey",
    success: { status: 200, description: "Endpoints", schema: obj({ endpoints: arr(ref("WebhookEndpoint")) }) },
    errors: AUTH_ERRORS,
  },
  {
    method: "delete",
    path: "/v1/webhook-endpoints/{id}",
    summary: "Delete a webhook endpoint",
    description: "Nothing more is sent to it; deliveries still queued for it are given up.",
    auth: "apiKey",
    params: [idParam("webhook endpoint")],
    success: { status: 200, description: "Deleted", schema: obj({ ok: { type: "boolean", const: true } }), example: { ok: true } },
    errors: [...AUTH_ERRORS, "not_found"],
  },
  {
    method: "get",
    path: "/v1/webhook-deliveries",
    summary: "Recent webhook deliveries",
    description: "Every delivery to your endpoints with its attempts, last status and next retry. Newest first.",
    auth: "apiKey",
    params: [limitParam],
    success: { status: 200, description: "Deliveries", schema: obj({ deliveries: arr(ref("WebhookDelivery")) }) },
    errors: AUTH_ERRORS,
  },
  {
    method: "get",
    path: "/v1/requests",
    summary: "Your API request log",
    description: "Your own calls, newest first, with bodies (secrets removed), status, duration and the flow they created or acted on.",
    auth: "apiKey",
    params: [limitParam],
    success: { status: 200, description: "Requests", schema: obj({ requests: arr(ref("ApiRequestRecord")) }) },
    errors: AUTH_ERRORS,
  },
  {
    method: "get",
    path: "/v1/events/stream",
    summary: "Live events of your account",
    description:
      "Server-sent events: unnamed messages `data: <DemoEvent JSON>`, `id: <seq>`, a `: ping` every 15 s. Only your own events, no chain.block. Browsers may pass the key as `?access_token=` because EventSource cannot set headers.",
    auth: "apiKey",
    params: [sinceParam, { name: "access_token", in: "query", description: "The API key, for EventSource clients", schema: { type: "string" } }],
    success: { status: 200, description: "An event stream", schema: ref("DemoEvent"), contentType: "text/event-stream" },
    errors: AUTH_ERRORS,
  },
  {
    method: "get",
    path: "/v1/config",
    summary: "Public configuration",
    description: "What a partner needs to sign permits and read the chain: token address and EIP-712 name, chain id and public RPC, permit spender, policy thresholds, bank API base URL.",
    auth: "none",
    success: { status: 200, description: "Configuration", schema: ref("PublicConfig") },
    errors: ["rate_limited"],
  },
  {
    method: "get",
    path: "/v1/openapi.json",
    summary: "This document",
    description: "OpenAPI 3.1, generated from the request and response schemas the service validates with.",
    auth: "none",
    success: { status: 200, description: "OpenAPI document", schema: { type: "object" } },
    errors: [],
  },
  {
    method: "get",
    path: "/v1/docs",
    summary: "Readable API reference",
    description: "This reference as an HTML page.",
    auth: "none",
    success: { status: 200, description: "HTML", schema: { type: "string" }, contentType: "text/html" },
    errors: [],
  },
  {
    method: "get",
    path: "/v1/flows/{id}",
    summary: "Flow tracker data",
    description: "Every step of a mint or redemption with state, actor, times, a plain sentence and references, plus the swim-lane messages. No API key: the token in the flow's trackingUrl is the access. A wrong token is answered with 404.",
    auth: "tracking",
    params: [idParam("mint or redemption"), tokenParam],
    success: { status: 200, description: "The flow", schema: ref("FlowView") },
    errors: ["not_found", "rate_limited"],
  },
  {
    method: "get",
    path: "/v1/flows/{id}/stream",
    summary: "Live events of one flow",
    description: "Server-sent events of this flow, plus chain.block for blocks holding its transactions. Same wire format as /v1/events/stream.",
    auth: "tracking",
    params: [idParam("mint or redemption"), tokenParam, sinceParam],
    success: { status: 200, description: "An event stream", schema: ref("DemoEvent"), contentType: "text/event-stream" },
    errors: ["not_found", "rate_limited"],
  },
];

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

export function openApiDocument(config: IssuerConfig): Record<string, unknown> {
  const components = z.toJSONSchema(S.docs, { uri: (id) => `#/components/schemas/${id}`, unrepresentable: "any" }) as {
    schemas: Record<string, Record<string, unknown>>;
  };
  for (const schema of Object.values(components.schemas)) {
    delete schema.$schema;
    delete schema.$id;
  }

  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of ROUTES) {
    const responses: Record<string, unknown> = {
      [String(route.success.status)]: {
        description: route.success.description,
        content: {
          [route.success.contentType ?? "application/json"]: {
            schema: route.success.schema,
            ...(route.success.example !== undefined ? { example: route.success.example } : {}),
          },
        },
      },
    };
    if (route.errors.length > 0) {
      responses.default = {
        description: `Error. Codes: ${route.errors.join(", ")}.`,
        content: { "application/json": { schema: ref("ApiError"), example: { error: route.errors[0], message: "A plain sentence explaining what went wrong." } } },
      };
    }
    const operation: Record<string, unknown> = {
      summary: route.summary,
      description: route.description,
      operationId: `${route.method}${route.path.replace(/[{}]/g, "").replace(/[^a-zA-Z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
      tags: [route.auth === "tracking" ? "Flow tracker" : route.auth === "none" ? "Public" : "Partner"],
      security: route.auth === "apiKey" ? [{ partnerKey: [] }] : [],
      parameters: (route.params ?? []).map((p) => ({ name: p.name, in: p.in, required: p.required ?? p.in === "path", description: p.description, schema: p.schema, ...(p.example !== undefined ? { example: p.example } : {}) })),
      responses,
    };
    if (route.body) {
      operation.requestBody = {
        required: true,
        content: { "application/json": { schema: jsonSchema(route.body), ...(route.bodyExample !== undefined ? { example: route.bodyExample } : {}) } },
      };
    }
    (paths[route.path] ??= {})[route.method] = operation;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${config.token.coinName} partner sandbox API`,
      version: "1.0.0",
      description: [
        `Mint and redeem ${config.token.symbol} (${config.token.name}) against Singapore dollars, end to end, in a sandbox: test money at a sandbox bank, real transactions on ${config.chain.name} (chain ${config.chain.id}).`,
        "Authenticate with `Authorization: Bearer vsk_test_…` (issued by the issuer's admin). Money is integer SGD cents; the token has 6 decimals, so one cent is 10,000 base units.",
        "Every POST accepts an optional `Idempotency-Key`. Errors are `{ error, message }` with a non-2xx status. Requests are rate-limited per key and per IP (429 rate_limited).",
      ].join("\n\n"),
    },
    servers: [{ url: config.publicIssuerUrl }],
    tags: [
      { name: "Partner", description: "Needs your API key" },
      { name: "Flow tracker", description: "Public capability links: the token in trackingUrl is the access" },
      { name: "Public", description: "No authentication" },
    ],
    components: {
      securitySchemes: { partnerKey: { type: "http", scheme: "bearer", bearerFormat: "vsk_test_…", description: "Your partner API key" } },
      schemas: components.schemas,
    },
    paths,
  };
}


/* ───────────── HTML reference ─────────────
   One self-contained page, laid out the way partners know from other payment APIs: a sidebar of
   guides and endpoints grouped by resource, and for each endpoint the explanation on the left and a
   request you can paste plus the answer it gets on the right. Everything is rendered here from the
   same ROUTES table the OpenAPI document comes from, so the two cannot disagree. */

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const md = (value: string) => esc(value).replace(/`([^`]+)`/g, "<code>$1</code>");
const anchorOf = (route: Route) => `${route.method}-${route.path.replace(/[^a-z0-9]+/gi, "-")}`.replace(/-+/g, "-").replace(/-$/, "");

/** Every error code a route can answer with: its HTTP status and what it means, in plain words. */
const ERROR_INFO: Record<string, [number, string]> = {
  invalid_request: [400, "The body or a parameter does not match the schema. The message says which field."],
  invalid_wallet_address: [400, "Not a valid EVM address."],
  unauthorized: [401, "No API key, or one that is wrong or revoked."],
  forbidden: [403, "Your partner account is not active."],
  not_found: [404, "No such id, or it belongs to another partner."],
  wallet_already_registered: [409, "You registered this address before."],
  wallet_not_active: [409, "The wallet is blocked, or you have no active wallet."],
  wallet_frozen: [409, "Compliance has frozen this wallet on-chain."],
  idempotency_conflict: [409, "This Idempotency-Key was used before with a different body."],
  wallet_not_registered: [422, "Register the wallet first."],
  limit_exceeded: [422, "Over a sandbox limit: amount, outstanding coins, flows per day or endpoints."],
  insufficient_token_balance: [422, "The wallet holds fewer coins than the amount."],
  permit_expired: [422, "The permit's deadline has passed. Sign a new one."],
  permit_invalid: [422, "The permit's signature does not verify for this wallet, amount and nonce."],
  unsafe_webhook_url: [422, "The URL resolves to a private, loopback or link-local address."],
  rate_limited: [429, "Too many requests. Wait for the number of seconds in Retry-After."],
  chain_unavailable: [502, "The blockchain node did not answer. Safe to retry."],
  sanctions_list_unavailable: [503, "The sanctions list is not loaded, so nobody can be screened. Retry shortly."],
};

const GROUPS: { id: string; title: string; blurb: string; match: (path: string) => boolean }[] = [
  { id: "account", title: "Account", blurb: "Who you are: your status, your bank account at the sandbox bank and your limits.", match: (p) => p === "/v1/partner" },
  { id: "wallets", title: "Wallets", blurb: "Coins only ever go to wallets you have registered, and every wallet is screened against the OFAC sanctions list first.", match: (p) => p.startsWith("/v1/wallets") || p === "/v1/balances" },
  { id: "mints", title: "Mints", blurb: "Singapore dollars in, coins out. Ask for coins, pay by bank transfer quoting the reference, and the coins arrive in your wallet.", match: (p) => p.startsWith("/v1/mints") },
  { id: "redemptions", title: "Redemptions", blurb: "Coins in, Singapore dollars out. Sign a permit in the wallet; the coins are destroyed before the cash is paid to your bank account.", match: (p) => p.startsWith("/v1/redemptions") },
  { id: "webhooks", title: "Webhooks", blurb: "Be told about every step instead of asking. Deliveries are signed and retried until you answer 2xx.", match: (p) => p.startsWith("/v1/webhook-") },
  { id: "activity", title: "Activity", blurb: "Your own request log, and a live stream of your events.", match: (p) => p === "/v1/requests" || p === "/v1/events/stream" },
  { id: "tracker", title: "Flow tracker", blurb: "Read-only views of one mint or redemption. No API key: the token in its trackingUrl is the access, so the link can be shared.", match: (p) => p.startsWith("/v1/flows") },
  { id: "public", title: "Public", blurb: "Open to anyone, no key needed.", match: () => true },
];
const groupOf = (route: Route) => GROUPS.find((g) => g.match(route.path))!;

/** Syntax colouring for JSON: every piece is escaped, then keys, strings, numbers and literals are wrapped. */
function highlightJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let out = "";
  let last = 0;
  for (const m of json.matchAll(token)) {
    out += esc(json.slice(last, m.index));
    if (m[1]) out += m[2] ? `<span class="t-key">${esc(m[1])}</span>${esc(m[2])}` : `<span class="t-str">${esc(m[1])}</span>`;
    else if (m[3]) out += `<span class="t-lit">${m[3]}</span>`;
    else out += `<span class="t-num">${m[4]}</span>`;
    last = (m.index ?? 0) + m[0].length;
  }
  return out + esc(json.slice(last));
}

/** A curl command a partner can paste: real method, path, headers and body, with placeholders for the secrets. */
function curlFor(route: Route, base: string): string {
  const exampleId = route.path.includes("/mints") || route.path.includes("/flows")
    ? exampleMint.id
    : route.path.includes("/redemptions")
      ? exampleRedemption.id
      : "whe_1a2b3c4d5e6f7081";
  let path = route.path.replace("{id}", exampleId);
  if (route.auth === "tracking") path += route.path.endsWith("/stream") ? "?t=$TRACKING_TOKEN&since=0" : "?t=$TRACKING_TOKEN";
  const lines: string[] = [];
  const stream = route.success.contentType === "text/event-stream";
  lines.push(`curl${stream ? " -N" : ""}${route.method === "get" ? "" : ` -X ${route.method.toUpperCase()}`} "${base}${path}"`);
  if (route.auth === "apiKey") lines.push(`-H "Authorization: Bearer $VANDA_API_KEY"`);
  if (route.body) {
    lines.push(`-H "Content-Type: application/json"`);
    if (route.idempotent) lines.push(`-H "Idempotency-Key: order-2026-0001"`);
    lines.push(`-d '${JSON.stringify(route.bodyExample ?? {}, null, 2).replace(/\n/g, "\n  ")}'`);
  }
  const text = lines.join(" \\\n  ");
  return esc(text)
    .replace(/^curl/, '<span class="t-cmd">curl</span>')
    .replace(/(\s)(-[A-Za-z])\b/g, '$1<span class="t-flag">$2</span>')
    .replace(/(\$[A-Z_]+)/g, '<span class="t-var">$1</span>')
    .replace(/(&quot;[^&\n]*?&quot;)/g, '<span class="t-str">$1</span>');
}

/** What the call answers: the documented example, a sample event stream, or the schema's name. */
function responseFor(route: Route): string {
  const s = route.success;
  if (s.example !== undefined) return highlightJson(s.example);
  if (s.contentType === "text/event-stream") {
    return esc(`retry: 2000
: connected

id: 42
data: {"seq":42,"type":"mint.completed","flowId":"${exampleMint.id}", …}

: ping`);
  }
  if (s.contentType === "text/html") return esc("<!doctype html> … this page");
  const refName = (schema: Record<string, unknown>): string | null => {
    if (typeof schema.$ref === "string") return schema.$ref.split("/").pop() ?? null;
    const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (!props) return null;
    const [key, value] = Object.entries(props)[0] ?? [];
    if (!key || !value) return null;
    const inner = value.items ? refName(value.items as Record<string, unknown>) : refName(value);
    return inner ? `{ "${key}": ${value.items ? `[ ${inner}, … ]` : inner} }` : null;
  };
  const name = refName(s.schema);
  return name ? `<span class="t-com">// Shape: ${esc(name)}. Full schema in /v1/openapi.json.</span>` : esc(JSON.stringify(s.schema, null, 2));
}

/** A short type word for a JSON Schema node: string, integer, object, string (0x…), and so on. */
function typeOf(schema: Record<string, unknown>): string {
  if (schema.$ref) return String(schema.$ref).split("/").pop() ?? "object";
  if (Array.isArray(schema.anyOf)) return (schema.anyOf as Record<string, unknown>[]).map(typeOf).join(" | ");
  if (schema.type === "array") return `${typeOf((schema.items ?? {}) as Record<string, unknown>)}[]`;
  if (schema.type === "string" && typeof schema.pattern === "string" && schema.pattern.includes("0x")) return "string (0x…)";
  return String(schema.type ?? "any");
}

/** Plain constraints worth knowing before sending: ranges, lengths, formats. */
function rulesOf(schema: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof schema.minimum === "number" || typeof schema.exclusiveMinimum === "number") {
    out.push(`min ${schema.minimum ?? `> ${schema.exclusiveMinimum}`}`);
  }
  if (typeof schema.maximum === "number") out.push(`max ${Number(schema.maximum).toLocaleString("en-SG")}`);
  if (typeof schema.maxLength === "number") out.push(`up to ${schema.maxLength} characters`);
  if (typeof schema.pattern === "string" && schema.pattern.includes("0x")) out.push("0x followed by 40 hex digits");
  return out;
}

/** The fields of a request body, nested objects flattened one level (permit.deadline, …). */
function bodyRows(schema: Record<string, unknown>, prefix = ""): string {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required ?? []) as string[]);
  return Object.entries(props)
    .map(([name, prop]) => {
      const rules = rulesOf(prop);
      const row = `<tr>
        <td><code class="field">${esc(prefix + name)}</code>${required.has(name) ? '<span class="req">required</span>' : '<span class="opt">optional</span>'}</td>
        <td><span class="type">${esc(typeOf(prop))}</span></td>
        <td>${prop.description ? md(String(prop.description)) : ""}${rules.length ? `<div class="rules">${rules.map(esc).join(" · ")}</div>` : ""}</td>
      </tr>`;
      return prop.type === "object" && prop.properties ? row + bodyRows(prop, `${prefix}${name}.`) : row;
    })
    .join("");
}

function paramRows(params: Param[]): string {
  return params
    .map(
      (p) => `<tr>
        <td><code class="field">${esc(p.name)}</code>${p.required || p.in === "path" ? '<span class="req">required</span>' : '<span class="opt">optional</span>'}</td>
        <td><span class="type">${esc(p.in)}</span></td>
        <td>${md(p.description)}${rulesOf(p.schema).length ? `<div class="rules">${rulesOf(p.schema).map(esc).join(" · ")}</div>` : ""}</td>
      </tr>`,
    )
    .join("");
}

const AUTH_WORDS: Record<Auth, string> = {
  apiKey: "API key",
  tracking: "Tracking token",
  none: "None",
};

function endpoint(route: Route, base: string): string {
  const errors = route.errors
    .map((code) => {
      const info = ERROR_INFO[code];
      return `<li title="${esc(info?.[1] ?? "")}"><span class="status s${String(info?.[0] ?? 400)[0]}">${info?.[0] ?? ""}</span><code>${esc(code)}</code></li>`;
    })
    .join("");
  return `<article class="ep" id="${anchorOf(route)}" data-group="${groupOf(route).id}">
  <div class="ep-doc">
    <p class="ep-path"><span class="m ${route.method}">${route.method.toUpperCase()}</span><code>${esc(route.path)}</code></p>
    <h3>${esc(route.summary)}</h3>
    <p class="ep-desc">${md(route.description)}</p>
    <dl class="ep-facts">
      <div><dt>Authentication</dt><dd>${AUTH_WORDS[route.auth]}</dd></div>
      <div><dt>Success</dt><dd><span class="status s2">${route.success.status}</span> ${esc(route.success.description)}</dd></div>
      ${route.idempotent ? '<div><dt>Retries</dt><dd>Safe with an Idempotency-Key</dd></div>' : ""}
    </dl>
    ${route.params?.length ? `<h4>Parameters</h4><table class="fields"><tbody>${paramRows(route.params)}</tbody></table>` : ""}
    ${route.body ? `<h4>Request body</h4><table class="fields"><tbody>${bodyRows(jsonSchema(route.body))}</tbody></table>` : ""}
    ${errors ? `<h4>Errors</h4><ul class="errs">${errors}</ul>` : ""}
  </div>
  <div class="ep-code">
    <figure class="panel">
      <figcaption><span>Request</span><button type="button" class="copy" aria-label="Copy the request">Copy</button></figcaption>
      <pre><code>${curlFor(route, base)}</code></pre>
    </figure>
    <figure class="panel">
      <figcaption><span>Response <span class="status s2">${route.success.status}</span></span><button type="button" class="copy" aria-label="Copy the response">Copy</button></figcaption>
      <pre><code>${responseFor(route)}</code></pre>
    </figure>
  </div>
</article>`;
}

const VERIFY_SAMPLE = `import { createHmac, timingSafeEqual } from "node:crypto";

// Use the raw request body, exactly as received, before any JSON parsing.
export function verifyVanda(rawBody, headers, secret) {
  const timestamp = headers["x-vanda-timestamp"];
  const given = String(headers["x-vanda-signature"] ?? "").replace(/^v1=/, "");
  const expected = createHmac("sha256", secret)
    .update(\`\${timestamp}.\${rawBody}\`)
    .digest("hex");
  // Refuse anything older than five minutes, so a captured delivery cannot be replayed.
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  return fresh && given.length === expected.length
    && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}`;

function highlightJs(source: string): string {
  return esc(source)
    .replace(/(\/\/[^\n]*)/g, '<span class="t-com">$1</span>')
    .replace(/\b(import|from|export|function|const|return)\b/g, '<span class="t-kw">$1</span>')
    .replace(/(&quot;[^&\n]*?&quot;)/g, '<span class="t-str">$1</span>');
}

const WEBHOOK_EVENTS = [
  "wallet.activated", "wallet.blocked",
  "mint.created", "mint.funds_received", "mint.awaiting_approval", "mint.completed", "mint.rejected", "mint.failed", "mint.expired",
  "redemption.created", "redemption.awaiting_approval", "redemption.completed", "redemption.rejected", "redemption.failed",
];

export function docsHtml(config: IssuerConfig, doc: Record<string, unknown>): string {
  const info = doc.info as { title: string; version: string };
  const base = config.publicIssuerUrl;
  const { token, chain } = config;
  const limits = config.rateLimits;

  const groups = GROUPS.map((group) => ({ group, routes: ROUTES.filter((r) => groupOf(r) === group) })).filter((g) => g.routes.length > 0);

  const nav = groups
    .map(
      ({ group, routes }) => `<div class="nav-group" data-group="${group.id}">
      <a class="nav-head" href="#${group.id}">${esc(group.title)}</a>
      <ul>${routes
        .map((r) => `<li><a href="#${anchorOf(r)}" data-text="${esc(`${r.method} ${r.path} ${r.summary}`.toLowerCase())}"><span class="m ${r.method}">${r.method === "delete" ? "DEL" : r.method.toUpperCase()}</span><span>${esc(r.summary)}</span></a></li>`)
        .join("")}</ul>
    </div>`,
    )
    .join("");

  const errorRows = Object.entries(ERROR_INFO)
    .filter(([code]) => ROUTES.some((r) => r.errors.includes(code)))
    .map(([code, [status, meaning]]) => `<tr><td><span class="status s${String(status)[0]}">${status}</span></td><td><code>${esc(code)}</code></td><td>${esc(meaning)}</td></tr>`)
    .join("");

  const sections = groups
    .map(
      ({ group, routes }) => `<section class="group" id="${group.id}">
      <header class="group-head"><h2>${esc(group.title)}</h2><p>${esc(group.blurb)}</p></header>
      ${routes.map((r) => endpoint(r, base)).join("\n")}
    </section>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(info.title)} · API reference</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Cg transform='translate(20 20)' fill='%2334d399'%3E%3Cellipse cy='-9.4' rx='5.4' ry='9.6'/%3E%3Cellipse cy='-9.4' rx='5.4' ry='9.6' transform='rotate(72)'/%3E%3Cellipse cy='-9.4' rx='5.4' ry='9.6' transform='rotate(144)'/%3E%3Cellipse cy='-9.4' rx='5.4' ry='9.6' transform='rotate(216)'/%3E%3Cellipse cy='-9.4' rx='5.4' ry='9.6' transform='rotate(288)'/%3E%3Ccircle r='3.4' fill='%236aa5ff'/%3E%3C/g%3E%3C/svg%3E">
<script>
  /* The same light, dark or "match my system" as the web app, set before the first paint. The choice
     comes from the link that opened this page (?theme=), else from the cookie the web app shares
     with this page (cookies ignore the port), else dark, the app's default. */
  (function () {
    var choice = "dark";
    try {
      var asked = new URLSearchParams(location.search).get("theme");
      var shared = document.cookie.match(/(?:^|;\\s*)vanda_theme=(light|dark|system)\\b/);
      if (asked === "light" || asked === "dark" || asked === "system") {
        choice = asked;
        document.cookie = "vanda_theme=" + asked + "; Path=/; Max-Age=31536000; SameSite=Lax";
        history.replaceState(null, "", location.pathname + location.hash);
      } else if (shared) {
        choice = shared[1];
      }
    } catch (e) {}
    var dark = choice === "dark" || (choice === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.choice = choice;
  })();
</script>
<style>
  :root {
    --bg: #070b0a; --side: #0b1110; --surface: #0e1513; --surface-2: #151e1b; --code-bg: #0a100e;
    --line: #1f2a26; --line-2: #2e3d37; --ink: #e9f0ec; --ink-2: #a8b8b1; --ink-3: #82948c;
    --coin: #34d399; --coin-ink: #5ee6ab; --coin-soft: #0d2a20; --cash: #6aa5ff; --cash-soft: #101f36;
    --wait: #f0b94a; --wait-soft: #2a2110; --danger: #ff8396; --danger-soft: #33141d;
    --t-key: #85b4f7; --t-str: #5ee6ab; --t-num: #f0b94a; --t-lit: #c49bff; --t-com: #6b7d75; --t-kw: #c49bff;
    color-scheme: dark;
  }
  :root[data-theme="light"] {
    --bg: #ffffff; --side: #f5f7f6; --surface: #ffffff; --surface-2: #f2f5f3; --code-bg: #0e1513;
    --line: #e1e7e4; --line-2: #c9d3ce; --ink: #0f1a16; --ink-2: #4a5852; --ink-3: #66746e;
    --coin: #0e9f62; --coin-ink: #067a47; --coin-soft: #e3f4ec; --cash: #2f6fdb; --cash-soft: #e6eefb;
    --wait: #8a5a00; --wait-soft: #fbf1dc; --danger: #b4263a; --danger-soft: #fbe6e9;
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; scroll-padding-top: 76px; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  code, pre { font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace; }
  a { color: var(--coin-ink); text-decoration: none; }
  a:hover { text-decoration: underline; }
  p code, td code, li code, dd code { font-size: 0.86em; padding: 1px 5px; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--line); }

  /* Top bar */
  .top { position: sticky; top: 0; z-index: 20; height: 60px; display: flex; align-items: center; gap: 16px; padding: 0 24px; background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }
  .brand { display: flex; align-items: center; gap: 10px; color: var(--ink); font-weight: 800; font-size: 16px; letter-spacing: -0.01em; }
  .brand:hover { text-decoration: none; }
  .brand small { font-weight: 600; font-size: 13px; color: var(--ink-3); padding-left: 10px; border-left: 1px solid var(--line-2); }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font: 600 12px/1.4 ui-monospace, monospace; border: 1px solid var(--line-2); color: var(--ink-2); }
  .pill.env { border-color: color-mix(in srgb, var(--wait) 45%, transparent); color: var(--wait); background: var(--wait-soft); font-family: inherit; }
  .top-end { margin-left: auto; display: flex; align-items: center; gap: 10px; }
  .top-end a.pill:hover { text-decoration: none; border-color: var(--coin); color: var(--ink); }
  /* The same switch as the web app's: light, match my system, dark. */
  .theme-switch { display: inline-flex; gap: 2px; padding: 2px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface-2); }
  .theme-opt { display: inline-grid; place-items: center; width: 28px; height: 24px; border: 0; border-radius: 999px; background: transparent; color: var(--ink-3); cursor: pointer; }
  .theme-opt:hover { color: var(--ink); }
  .theme-opt[aria-pressed="true"] { background: var(--surface); color: var(--coin-ink); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

  /* Shell */
  .shell { display: grid; grid-template-columns: 284px minmax(0, 1fr); }
  .side { position: sticky; top: 60px; height: calc(100vh - 60px); overflow-y: auto; padding: 20px 14px 40px; background: var(--side); border-right: 1px solid var(--line); }
  .search { width: 100%; margin-bottom: 18px; padding: 8px 11px; border-radius: 8px; border: 1px solid var(--line-2); background: var(--surface); color: var(--ink); font: inherit; font-size: 13.5px; }
  .search:focus { outline: 2px solid color-mix(in srgb, var(--coin) 45%, transparent); border-color: var(--coin); }
  .nav-label { margin: 0 8px 6px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); }
  .side ul { list-style: none; margin: 0 0 14px; padding: 0; }
  .side li a { display: flex; align-items: center; gap: 9px; padding: 5px 8px; border-radius: 7px; color: var(--ink-2); font-size: 13.5px; line-height: 1.3; }
  .side li a:hover { background: var(--surface-2); color: var(--ink); text-decoration: none; }
  .side li a[aria-current="true"] { background: var(--coin-soft); color: var(--ink); }
  .nav-head { display: block; margin: 0 8px 4px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); }
  .nav-head:hover { color: var(--ink); text-decoration: none; }
  .side .m { min-width: 40px; font-size: 9.5px; padding: 2px 0; }

  /* Method badges and status codes */
  .m { display: inline-block; min-width: 54px; text-align: center; border-radius: 5px; padding: 2px 7px; font: 700 11px/1.4 ui-monospace, monospace; letter-spacing: 0.03em; }
  .m.get { color: var(--cash); background: var(--cash-soft); }
  .m.post { color: var(--coin-ink); background: var(--coin-soft); }
  .m.delete { color: var(--danger); background: var(--danger-soft); }
  .status { display: inline-block; min-width: 34px; text-align: center; border-radius: 5px; padding: 0 5px; font: 700 11.5px/1.6 ui-monospace, monospace; }
  .status.s2 { color: var(--coin-ink); background: var(--coin-soft); }
  .status.s4 { color: var(--wait); background: var(--wait-soft); }
  .status.s5 { color: var(--danger); background: var(--danger-soft); }

  /* Content */
  main { min-width: 0; padding: 0 clamp(20px, 3.2vw, 48px) 120px; }
  .hero { max-width: 1180px; padding: 48px 0 18px; }
  .hero h1 { margin: 10px 0 12px; font-size: clamp(30px, 3vw, 40px); line-height: 1.15; letter-spacing: -0.025em; }
  .eyebrow { margin: 0; font-size: 12px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: var(--coin-ink); }
  .lead { max-width: 760px; margin: 0; font-size: 17px; color: var(--ink-2); }
  .facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; max-width: 1180px; margin: 28px 0 8px; }
  .fact { padding: 16px 18px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
  .fact dt { margin-bottom: 6px; font-size: 11.5px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); }
  .fact dd { margin: 0; font-size: 14px; color: var(--ink-2); }
  .fact dd code { color: var(--ink); }

  .guide, .group { max-width: 1180px; padding-top: 44px; }
  #getting-started { padding-top: 22px; }
  .guide h2, .group-head h2 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.015em; }
  .guide > p, .group-head p { max-width: 760px; margin: 0 0 14px; color: var(--ink-2); }
  .guide-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-top: 18px; }
  .card { padding: 20px 22px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
  .card h3 { margin: 0 0 6px; font-size: 16px; }
  .card p { margin: 0 0 10px; font-size: 14px; color: var(--ink-2); }
  .card p:last-child { margin-bottom: 0; }
  .group-head { padding-bottom: 6px; border-bottom: 1px solid var(--line); margin-bottom: 8px; }

  /* One endpoint: the explanation on the left, the request and the answer on the right */
  .ep { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 32px; padding: 36px 0; border-bottom: 1px solid var(--line); }
  .ep:last-child { border-bottom: 0; }
  .ep-path { display: flex; align-items: center; gap: 10px; margin: 0 0 10px; }
  .ep-path code { font-size: 14px; color: var(--ink); word-break: break-all; }
  .ep h3 { margin: 0 0 8px; font-size: 20px; letter-spacing: -0.01em; }
  .ep-desc { margin: 0 0 18px; color: var(--ink-2); }
  .ep-facts { display: flex; flex-wrap: wrap; gap: 8px 26px; margin: 0 0 22px; padding: 12px 14px; border-radius: 10px; background: var(--surface-2); }
  .ep-facts dt { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-3); }
  .ep-facts dd { margin: 2px 0 0; font-size: 13.5px; }
  h4 { margin: 22px 0 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); }
  table { width: 100%; border-collapse: collapse; }
  table.fields td { padding: 11px 10px 11px 0; border-top: 1px solid var(--line); vertical-align: top; font-size: 14px; color: var(--ink-2); }
  table.fields tr:last-child td { border-bottom: 1px solid var(--line); }
  table.fields td:first-child { width: 38%; }
  table.fields td:nth-child(2) { width: 18%; }
  code.field { padding: 0; border: 0; background: none; font-size: 13.5px; font-weight: 600; color: var(--ink); }
  .req, .opt { display: block; margin-top: 3px; font-size: 11.5px; }
  .req { color: var(--wait); }
  .opt { color: var(--ink-3); }
  .type { font: 12.5px/1.5 ui-monospace, monospace; color: var(--ink-3); }
  .rules { margin-top: 4px; font-size: 12.5px; color: var(--ink-3); }
  .errs { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 0; padding: 0; }
  .errs li { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px 3px 4px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); cursor: help; }
  .errs li code { padding: 0; border: 0; background: none; font-size: 12.5px; }

  .ep-code { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .panel { position: sticky; top: 80px; margin: 0; overflow: hidden; border-radius: 12px; border: 1px solid #1f2a26; background: var(--code-bg); }
  .panel + .panel { position: static; }
  .panel figcaption { display: flex; align-items: center; justify-content: space-between; padding: 9px 14px; border-bottom: 1px solid #1f2a26; background: #0e1513; font-size: 12px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #82948c; }
  .panel figcaption > span { display: inline-flex; align-items: center; gap: 8px; }
  .panel pre { margin: 0; padding: 16px 18px; max-height: 440px; overflow: auto; color: #dfe8e3; font-size: 12.8px; line-height: 1.65; tab-size: 2; }
  .copy { border: 1px solid #2e3d37; background: transparent; color: #a8b8b1; border-radius: 6px; padding: 3px 9px; font: 600 11.5px/1.3 inherit; letter-spacing: 0; text-transform: none; cursor: pointer; }
  .copy:hover { border-color: #34d399; color: #e9f0ec; }
  .copy.done { border-color: #34d399; color: #5ee6ab; }
  .t-key { color: #85b4f7; } .t-str { color: #5ee6ab; } .t-num { color: #f0b94a; } .t-lit { color: #c49bff; }
  .t-com { color: #6b7d75; font-style: italic; } .t-kw { color: #c49bff; } .t-cmd { color: #e9f0ec; font-weight: 700; } .t-flag { color: #85b4f7; } .t-var { color: #f0b94a; }

  .codes td { padding: 9px 12px 9px 0; border-top: 1px solid var(--line); font-size: 14px; color: var(--ink-2); vertical-align: top; }
  .codes td:first-child { width: 64px; }
  .codes td:nth-child(2) { width: 260px; }
  .events { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 10px 0 0; padding: 0; }
  .events li code { font-size: 12px; }
  footer.foot { max-width: 1180px; margin-top: 56px; padding-top: 20px; border-top: 1px solid var(--line); font-size: 13px; color: var(--ink-3); }

  @media (max-width: 1240px) {
    .ep { grid-template-columns: minmax(0, 1fr); gap: 20px; }
    .panel { position: static; }
  }
  @media (max-width: 900px) {
    .shell { grid-template-columns: minmax(0, 1fr); }
    .side { position: static; height: auto; max-height: 50vh; border-right: 0; border-bottom: 1px solid var(--line); }
    .facts, .guide-grid { grid-template-columns: minmax(0, 1fr); }
    .top { padding: 0 16px; }
    .top .pill.base { display: none; }
    .brand small { display: none; }
  }
  /* A phone: the top bar keeps the essentials, and each field becomes a small stacked block. */
  @media (max-width: 600px) {
    .top { gap: 10px; }
    .top .pill.env, .top .pill:not(.base):not(.env):first-of-type { display: none; }
    table.fields tr { display: block; padding: 12px 0; border-top: 1px solid var(--line); }
    table.fields tr:last-child { border-bottom: 1px solid var(--line); }
    table.fields td { display: inline; padding: 0; border: 0 !important; }
    table.fields td:first-child, table.fields td:nth-child(2) { width: auto; }
    table.fields td:nth-child(2) { margin-left: 8px; }
    table.fields td:last-child { display: block; margin-top: 6px; }
    .req, .opt { display: inline; margin: 0 0 0 8px; }
    .codes td:nth-child(2) { width: auto; }
  }
</style>
</head>
<body>
<header class="top">
  <a class="brand" href="#overview">
    <svg width="22" height="22" viewBox="0 0 40 40" aria-hidden="true"><g transform="translate(20 20)" fill="var(--coin)">${[0, 72, 144, 216, 288]
      .map((a) => `<ellipse cy="-9.4" rx="5.4" ry="9.6" transform="rotate(${a})"/>`)
      .join("")}<circle r="3.4" fill="var(--cash)"/></g></svg>
    ${esc(token.coinName)} <small>API reference</small>
  </a>
  <span class="pill">v${esc(info.version)}</span>
  <span class="pill env">Sandbox · test money</span>
  <div class="top-end">
    <span class="pill base" title="Base URL">${esc(base)}</span>
    <a class="pill" href="/v1/openapi.json">openapi.json</a>
    <div class="theme-switch" role="group" aria-label="Colour theme">
      <button type="button" class="theme-opt" data-choice="light" title="Light"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4"/><path d="m5.6 5.6 1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"/></svg><span class="sr-only">Light</span></button>
      <button type="button" class="theme-opt" data-choice="system" title="Match my system"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17Z"/></svg><span class="sr-only">Match my system</span></button>
      <button type="button" class="theme-opt" data-choice="dark" title="Dark"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M20 14.2A8.2 8.2 0 0 1 9.8 4 8.5 8.5 0 1 0 20 14.2Z"/></svg><span class="sr-only">Dark</span></button>
    </div>
  </div>
</header>

<div class="shell">
  <nav class="side" aria-label="Contents">
    <input class="search" type="search" placeholder="Filter endpoints…" aria-label="Filter endpoints" id="filter">
    <p class="nav-label">Getting started</p>
    <ul>
      <li><a href="#overview">Overview</a></li>
      <li><a href="#authentication">Authentication</a></li>
      <li><a href="#money">Money and amounts</a></li>
      <li><a href="#idempotency">Idempotency</a></li>
      <li><a href="#errors">Errors</a></li>
      <li><a href="#rate-limits">Rate limits</a></li>
      <li><a href="#webhooks-guide">Verifying webhooks</a></li>
    </ul>
    ${nav}
  </nav>

  <main>
    <section class="hero" id="overview">
      <p class="eyebrow">${esc(token.coinName)} partner API · ${esc(chain.name)}</p>
      <h1>${esc(info.title)}</h1>
      <p class="lead">Turn Singapore dollars into ${esc(token.symbol)} and back, end to end: real payments at a sandbox bank, real sanctions screening, real transactions on ${esc(chain.name)}. Every request your system makes here is the request it will make in production.</p>
      <dl class="facts">
        <div class="fact"><dt>Base URL</dt><dd><code>${esc(base)}</code></dd></div>
        <div class="fact"><dt>Authentication</dt><dd><code>Authorization: Bearer vsk_test_…</code></dd></div>
        <div class="fact"><dt>Format</dt><dd>JSON in, JSON out. Amounts in integer SGD cents.</dd></div>
      </dl>
    </section>

    <section class="guide" id="getting-started">
      <div class="guide-grid">
        <div class="card" id="authentication">
          <h3>Authentication</h3>
          <p>Send your API key as a bearer token on every call. Keys start with <code>vsk_test_</code> and are issued by the ${esc(token.coinName)} team; each is shown once, so keep it in your secret store.</p>
          <p>Flow-tracker links need no key: the <code>t</code> token inside each <code>trackingUrl</code> is the access, so a link can be shared with your own customer.</p>
        </div>
        <div class="card" id="money">
          <h3>Money and amounts</h3>
          <p>Every amount is an integer number of Singapore cents: <code>50000</code> is S$500.00. Never send decimals.</p>
          <p>${esc(token.symbol)} has ${token.decimals} decimals on-chain, so one cent is 10,000 base units. One ${esc(token.symbol)} is always backed by one Singapore dollar.</p>
        </div>
        <div class="card" id="idempotency">
          <h3>Idempotency</h3>
          <p>Every POST accepts an optional <code>Idempotency-Key</code> header. Repeating a call with the same key and body returns the first answer instead of doing it twice, so a timeout is always safe to retry.</p>
          <p>The same key with a different body is refused with <code>409 idempotency_conflict</code>.</p>
        </div>
        <div class="card" id="rate-limits">
          <h3>Rate limits</h3>
          <p>Up to <b>${limits.perKeyPerMinute.toLocaleString("en-SG")}</b> requests a minute per API key and <b>${limits.perIpPerMinute.toLocaleString("en-SG")}</b> per IP address. Over that you get <code>429 rate_limited</code> with a <code>Retry-After</code> header in seconds.</p>
          <p>Lists return the newest first; <code>limit</code> takes 1 to 200 and defaults to 50.</p>
        </div>
      </div>
    </section>

    <section class="guide" id="errors">
      <h2>Errors</h2>
      <p>Any status outside 2xx comes with a JSON body of the same shape: a stable machine code to branch on, and a sentence to show or log.</p>
      <figure class="panel" style="position:static;max-width:560px;margin:14px 0 18px"><figcaption><span>Error body</span></figcaption><pre><code>${highlightJson({ error: "wallet_not_registered", message: "Register the wallet with POST /v1/wallets first." })}</code></pre></figure>
      <table class="codes"><tbody>${errorRows}</tbody></table>
    </section>

    <section class="guide" id="webhooks-guide">
      <h2>Verifying webhooks</h2>
      <p>Each delivery is a POST of a JSON <code>WebhookPayload</code> to your endpoint with three headers: <code>x-vanda-event-id</code>, <code>x-vanda-timestamp</code> (unix seconds) and <code>x-vanda-signature: v1=&lt;hex&gt;</code>, an HMAC-SHA256 of <code>timestamp.rawBody</code> with your endpoint's secret. Answer any 2xx to acknowledge; otherwise it is retried with backoff, 1 second doubling to 60, at most 12 attempts. Use the event id to ignore repeats.</p>
      <figure class="panel" style="position:static;max-width:860px;margin:14px 0 10px"><figcaption><span>Verify a delivery · Node</span><button type="button" class="copy" aria-label="Copy the sample">Copy</button></figcaption><pre><code>${highlightJs(VERIFY_SAMPLE)}</code></pre></figure>
      <h4>Event types</h4>
      <ul class="events">${WEBHOOK_EVENTS.map((e) => `<li><code>${e}</code></li>`).join("")}</ul>
    </section>

    ${sections}

    <footer class="foot">${esc(info.title)} v${esc(info.version)} · Sandbox: test money only, and no ${esc(token.symbol)} here has any value. The machine-readable version of this reference is <a href="/v1/openapi.json">/v1/openapi.json</a> (OpenAPI 3.1).</footer>
  </main>
</div>

<script>
(function () {
  /* Light, dark or the system's, shared with the web app through the vanda_theme cookie: a change
     here shows in the app, and a change in the app shows here when this tab comes back. */
  var root = document.documentElement;
  var media = matchMedia("(prefers-color-scheme: dark)");
  var options = document.querySelectorAll(".theme-opt");
  var apply = function (choice) {
    root.dataset.choice = choice;
    root.dataset.theme = choice === "dark" || (choice === "system" && media.matches) ? "dark" : "light";
    options.forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.choice === choice)); });
  };
  var shared = function () {
    var m = document.cookie.match(/(?:^|;\\s*)vanda_theme=(light|dark|system)\\b/);
    return m ? m[1] : null;
  };
  apply(root.dataset.choice || "dark");
  options.forEach(function (button) {
    button.addEventListener("click", function () {
      try { document.cookie = "vanda_theme=" + button.dataset.choice + "; Path=/; Max-Age=31536000; SameSite=Lax"; } catch (e) {}
      apply(button.dataset.choice);
    });
  });
  media.addEventListener("change", function () { if (root.dataset.choice === "system") apply("system"); });
  var follow = function () { var c = shared(); if (c && c !== root.dataset.choice) apply(c); };
  addEventListener("focus", follow);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") follow(); });

  /* Copy buttons copy the code exactly as shown. */
  document.querySelectorAll(".copy").forEach(function (button) {
    button.addEventListener("click", function () {
      var text = button.closest("figure").querySelector("pre").innerText;
      navigator.clipboard.writeText(text).then(function () {
        button.textContent = "Copied"; button.classList.add("done");
        setTimeout(function () { button.textContent = "Copy"; button.classList.remove("done"); }, 1400);
      });
    });
  });

  /* The filter narrows the endpoint list in the sidebar as you type. */
  var filter = document.getElementById("filter");
  filter.addEventListener("input", function () {
    var q = filter.value.trim().toLowerCase();
    document.querySelectorAll(".nav-group").forEach(function (group) {
      var shown = 0;
      group.querySelectorAll("li").forEach(function (li) {
        var hit = !q || li.querySelector("a").dataset.text.indexOf(q) !== -1;
        li.style.display = hit ? "" : "none";
        if (hit) shown++;
      });
      group.style.display = shown ? "" : "none";
    });
  });

  /* The sidebar marks the endpoint you are reading. */
  var links = {};
  document.querySelectorAll(".side a[href^='#']").forEach(function (a) { links[a.getAttribute("href").slice(1)] = a; });
  var current = null;
  var spy = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      var link = links[entry.target.id];
      if (!link) return;
      if (current) current.removeAttribute("aria-current");
      link.setAttribute("aria-current", "true");
      current = link;
    });
  }, { rootMargin: "-80px 0px -70% 0px" });
  document.querySelectorAll(".ep, #overview, #authentication, #money, #idempotency, #errors, #rate-limits, #webhooks-guide").forEach(function (el) { spy.observe(el); });
})();
</script>
</body>
</html>`;
}
