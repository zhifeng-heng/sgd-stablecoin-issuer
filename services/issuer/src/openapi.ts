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

/* ───────────── HTML reference ───────────── */

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const code = (value: unknown) => `<pre><code>${esc(JSON.stringify(value, null, 2))}</code></pre>`;
const md = (value: string) => esc(value).replace(/`([^`]+)`/g, "<code>$1</code>");

export function docsHtml(config: IssuerConfig, doc: Record<string, unknown>): string {
  const info = doc.info as { title: string; description: string };
  const sections = ROUTES.map((route) => {
    const anchor = `${route.method}-${route.path.replace(/[^a-z0-9]+/gi, "-")}`;
    const auth = route.auth === "apiKey" ? "API key" : route.auth === "tracking" ? "Tracking token (?t=)" : "None";
    const params = (route.params ?? [])
      .map((p) => `<tr><td><code>${esc(p.name)}</code></td><td>${p.in}</td><td>${md(p.description)}</td></tr>`)
      .join("");
    return `<section id="${anchor}">
  <h3><span class="m ${route.method}">${route.method.toUpperCase()}</span> <code>${esc(route.path)}</code></h3>
  <p class="summary">${esc(route.summary)}. <span class="auth">Auth: ${auth}</span></p>
  <p>${md(route.description)}</p>
  ${params ? `<table><thead><tr><th>Parameter</th><th>In</th><th>Meaning</th></tr></thead><tbody>${params}</tbody></table>` : ""}
  ${route.body ? `<h4>Request body</h4>${route.bodyExample !== undefined ? code(route.bodyExample) : ""}<details><summary>Schema</summary>${code(jsonSchema(route.body))}</details>` : ""}
  <h4>${route.success.status} ${esc(route.success.description)}</h4>
  ${route.success.example !== undefined ? code(route.success.example) : `<p>Schema: <code>${esc(JSON.stringify(route.success.schema))}</code></p>`}
  ${route.errors.length ? `<p class="errors">Error codes: ${route.errors.map((e) => `<code>${esc(e)}</code>`).join(" ")}</p>` : ""}
</section>`;
  }).join("\n");
  const toc = ROUTES.map(
    (r) => `<li><a href="#${r.method}-${r.path.replace(/[^a-z0-9]+/gi, "-")}"><span class="m ${r.method}">${r.method.toUpperCase()}</span> ${esc(r.path)}</a></li>`,
  ).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(info.title)}</title>
<style>
  :root { --bg: #ffffff; --fg: #1d2330; --muted: #5b6475; --line: #dfe3ea; --code: #f4f6f9; --accent: #0b6e4f; }
  @media (prefers-color-scheme: dark) { :root { --bg: #11151c; --fg: #e6e9ef; --muted: #9aa3b2; --line: #2a313d; --code: #1a2029; --accent: #4fd1a5; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 980px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 26px; margin: 0 0 8px; } h2 { margin-top: 40px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
  h3 { font-size: 17px; margin: 0 0 4px; } h4 { margin: 14px 0 6px; font-size: 14px; color: var(--muted); }
  section { border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin: 16px 0; }
  code { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre { background: var(--code); padding: 12px; border-radius: 8px; overflow-x: auto; margin: 6px 0; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; } td, th { border-bottom: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; }
  .m { display: inline-block; min-width: 58px; text-align: center; font: 600 12px ui-monospace, monospace; border-radius: 5px; padding: 2px 6px; color: #fff; }
  .get { background: #2f6fd6; } .post { background: #0b8a5f; } .delete { background: #c0392b; }
  .summary { margin: 4px 0 8px; } .auth { color: var(--muted); } .errors { color: var(--muted); font-size: 14px; }
  ul.toc { columns: 2; list-style: none; padding: 0; } ul.toc li { margin: 3px 0; } a { color: var(--accent); text-decoration: none; }
  @media (max-width: 640px) { ul.toc { columns: 1; } }
</style>
</head>
<body><main>
<h1>${esc(info.title)}</h1>
${info.description.split("\n\n").map((p) => `<p>${md(p)}</p>`).join("")}
<p>Base URL: <code>${esc(config.publicIssuerUrl)}</code>. Machine-readable: <a href="/v1/openapi.json">/v1/openapi.json</a>.</p>
<h2>Verifying webhooks</h2>
<p>Each delivery carries <code>x-vanda-event-id</code>, <code>x-vanda-timestamp</code> and <code>x-vanda-signature: v1=&lt;hex&gt;</code>. Compute HMAC-SHA256 over <code>\${timestamp}.\${rawBody}</code> with your endpoint secret, compare in constant time, and refuse timestamps more than five minutes old.</p>
${code({ example: "const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');" })}
<h2>Endpoints</h2>
<ul class="toc">${toc}</ul>
${sections}
</main></body></html>`;
}
