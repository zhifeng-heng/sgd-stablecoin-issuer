/**
 * Partner API, flow tracker, webhooks, officer logins and admin endpoints.
 * Types only, like types.ts. Import with `import type`.
 *
 * A "partner" is a business customer of the issuer that mints and redeems through the API
 * (the Circle Mint model). Internally a partner is a `Customer` (types.ts) with API keys.
 * `customerId` and `partnerId` are the same id everywhere.
 */
import type {
  AppConfig,
  Cents,
  CheckResult,
  Hex,
  IsoTime,
  MintRequest,
  PermitSignature,
  Redemption,
  ScreeningResult,
  CustomerStatus,
} from "./types";

/* ───────────────────────── Partner resources ───────────────────────── */

export type WalletStatus = "screening" | "active" | "blocked";

export interface PartnerWallet {
  address: Hex; // checksummed
  label: string | null;
  status: WalletStatus;
  screening: ScreeningResult | null;
  createdAt: IsoTime;
}

export interface Partner {
  id: string;
  name: string;
  country: string;
  status: CustomerStatus;
  wallets: PartnerWallet[];
  bank: {
    bankName: string;
    accountId: string; // the partner's own account at the sandbox bank (payouts land here)
    standingVirtualAccountNumber: string | null; // deposits here without a reference mint to the first wallet
  };
  limits: SandboxLimits;
  createdAt: IsoTime;
  /** "admin": made by an admin and handed an API key; "showroom": onboarded by a guided-demo run. */
  createdVia?: "admin" | "showroom";
  /** Set when an admin removed it: its keys are off and it is off the console's list; its records stay. */
  archivedAt?: IsoTime | null;
}

/** Caps that keep a public sandbox from being drained of test gas. */
export interface SandboxLimits {
  maxOutstandingCents: Cents; // coins this partner may hold in total, default S$1,000,000
  maxFlowsPerDay: number; // mints + redemptions per rolling 24h, default 50
}

export interface DepositInstructions {
  bankName: string;
  bankBaseUrl: string; // the sandbox bank's API, so a partner can send the transfer by API
  virtualAccountNumber: string;
  reference: string; // must be quoted as the transfer reference
  amountCents: Cents;
  expiresAt: IsoTime;
}

/** Mint as returned by the partner API: the full MintRequest plus how to pay. */
export interface MintView extends MintRequest {
  depositInstructions: DepositInstructions | null; // null once funds are received or the intent expired
}

/* ───────────────────────── Partner API (Authorization: Bearer <api key>) ───────────────────────── */

/**
 * Base path /v1 on the issuer. Every POST accepts an optional `Idempotency-Key` header: a repeat with
 * the same key and body returns the first response; the same key with a different body is 409.
 *
 * GET    /v1/partner                         -> { partner: Partner }
 * POST   /v1/wallets                         CreateWalletBody -> 201 { wallet: PartnerWallet }   (screening completes before the response)
 * GET    /v1/wallets                         -> { wallets: PartnerWallet[] }
 * POST   /v1/mints                           CreateMintBody -> 201 { mint: MintView }
 * GET    /v1/mints?limit=&status=            -> { mints: MintView[] }   newest first
 * GET    /v1/mints/:id                       -> { mint: MintView }
 * POST   /v1/redemptions                     CreateRedemptionV1Body -> 201 { redemption: Redemption }
 * GET    /v1/redemptions?limit=&status=      -> { redemptions: Redemption[] }
 * GET    /v1/redemptions/:id                 -> { redemption: Redemption }
 * GET    /v1/balances                        -> { wallets: { address: Hex; balanceCents: Cents; frozen: boolean }[] }   read from the chain
 * POST   /v1/webhook-endpoints               { url } -> 201 { endpoint: WebhookEndpoint; secret: string }   secret shown once
 * GET    /v1/webhook-endpoints               -> { endpoints: WebhookEndpoint[] }
 * DELETE /v1/webhook-endpoints/:id           -> { ok: true }
 * GET    /v1/webhook-deliveries?limit=       -> { deliveries: WebhookDelivery[] }
 * GET    /v1/requests?limit=                 -> { requests: ApiRequestRecord[] }   this partner's own calls, newest first
 * GET    /v1/events/stream?since=<seq>       SSE of DemoEvent, only events of this partner (no chain.block)
 * GET    /v1/config                          -> PublicConfig, no auth (what a partner needs to sign permits and read the chain)
 * GET    /v1/openapi.json                    OpenAPI 3.1 document, no auth
 * GET    /v1/docs                            human-readable API reference, no auth
 *
 * Errors: ApiError (types.ts). Codes added for v1 include: unauthorized, forbidden, not_found,
 * idempotency_conflict, wallet_not_active, wallet_not_registered, limit_exceeded, permit_invalid,
 * permit_expired, insufficient_token_balance, rate_limited, sanctions_list_unavailable.
 */
/** Public, non-secret configuration. Same values as the matching parts of AppConfig. */
export interface PublicConfig {
  brand: AppConfig["brand"];
  token: AppConfig["token"]; // name, symbol, decimals, address: the EIP-2612 domain uses name, version "1"
  chain: AppConfig["chain"]; // id, name, rpcUrl (public), explorer URLs, confirmations
  permitSpender: Hex; // = AppConfig.roles.minter
  policy: AppConfig["policy"];
  bank: { name: string; baseUrl: string };
  notices: AppConfig["notices"];
}

export interface CreateWalletBody {
  address: Hex;
  label?: string;
}

export interface CreateMintBody {
  amountCents: Cents;
  walletAddress: Hex; // must be one of the partner's active wallets
}

/** Redemption signed by the partner's own wallet. Spender of the permit = AppConfig.roles.minter. */
export interface CreateRedemptionV1Body {
  walletAddress: Hex;
  amountCents: Cents;
  permit: PermitSignature;
}

/* ───────────────────────── Request log ───────────────────────── */

export interface ApiRequestRecord {
  id: string;
  at: IsoTime;
  partnerId: string;
  method: string;
  path: string; // without query string
  statusCode: number;
  durationMs: number;
  idempotencyKey: string | null;
  /** Request body with secrets removed (permit r/s shortened). Null for GET. */
  body: unknown;
  /** Id of the mint or redemption this call created or acted on, when there is one. */
  flowId: string | null;
  errorCode: string | null;
}

/* ───────────────────────── Webhooks to partners ───────────────────────── */

export interface WebhookEndpoint {
  id: string;
  url: string;
  createdAt: IsoTime;
}

/**
 * POSTed to each endpoint, JSON body WebhookPayload, headers:
 *   x-vanda-event-id, x-vanda-timestamp (unix seconds),
 *   x-vanda-signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}" with the endpoint secret>
 * Retried with backoff (1s doubling to 60s, at most 12 attempts) until a 2xx.
 */
export type WebhookEventType =
  | "wallet.activated"
  | "wallet.blocked"
  | "mint.created"
  | "mint.funds_received"
  | "mint.awaiting_approval"
  | "mint.completed"
  | "mint.rejected"
  | "mint.failed"
  | "mint.expired"
  | "redemption.created"
  | "redemption.awaiting_approval"
  | "redemption.completed"
  | "redemption.rejected"
  | "redemption.failed";

export interface WebhookPayload {
  id: string;
  type: WebhookEventType;
  createdAt: IsoTime;
  data: { mint?: MintView; redemption?: Redemption; wallet?: PartnerWallet };
}

export interface WebhookDelivery {
  id: string;
  endpointId: string;
  endpointHost: string; // host only, safe to show
  eventType: WebhookEventType;
  flowId: string | null;
  attempts: number;
  lastStatusCode: number | null; // null when the request did not get a response
  lastError: string | null;
  lastAttemptAt: IsoTime | null;
  deliveredAt: IsoTime | null;
  nextAttemptAt: IsoTime | null;
}

/* ───────────────────────── Flow tracker (public, capability link) ───────────────────────── */

/**
 * GET /v1/flows/:id?t=<token>          -> FlowView           (no API key; the token in trackingUrl is the access)
 * GET /v1/flows/:id/stream?t=<token>   -> SSE of DemoEvent whose flowId = id, plus chain.block events for blocks
 *                                         that hold this flow's transactions. Same wire format as /api/events/stream.
 * The web app refetches FlowView on every event; FlowView is the single source of truth for the tracker.
 */
export type FlowKind = "issuance" | "redemption";

export type IssuanceStepKey =
  | "requested" // intent created via API (or, without an intent, skipped)
  | "funds" // money arrived in the trust account, bank notice verified
  | "checks" // automatic pre-issue checks
  | "approval" // policy or officer approvals
  | "attestation" // proof of cash posted on-chain
  | "mint" // coins created on-chain
  | "delivered"; // books updated, reconciliation balanced, partner notified

export type RedemptionStepKey =
  | "requested" // signed permit received via API
  | "checks" // wallet active, not frozen, screened, balance, permit valid
  | "collect" // permit + transferFrom mined, coins held by the issuer
  | "approval" // treasury approval above the threshold (skipped below it)
  | "burn" // coins destroyed on-chain
  | "payout" // cash paid from the trust account to the partner's bank
  | "settled"; // new proof of cash posted, books balanced, partner notified

export type StepState = "pending" | "active" | "waiting" | "done" | "failed" | "skipped";
// active  = the system is working on it now (e.g. a transaction is in flight)
// waiting = blocked on someone outside the system (money not sent yet, an officer has not approved)

export type Actor =
  | { kind: "partner"; label: string } // the partner's API key, label = partner name
  | { kind: "bank"; label: string }
  | { kind: "issuer"; label: string }
  | { kind: "officer"; label: string } // e.g. "Compliance officer (Alicia Tan)"
  | { kind: "policy"; label: string }
  | { kind: "chain"; label: string } // e.g. "Base Sepolia"
  | { kind: "wallet"; label: string }; // the partner's wallet, label = short address

export interface StepRef {
  kind: "tx" | "block" | "bank_txn" | "ledger_entry" | "api_request" | "webhook";
  label: string; // "Mint transaction", "Block 18,233,101", "Bank transaction"
  value: string; // hash, number, or id
  url: string | null; // explorer link when the chain has one
}

export interface FlowStep {
  key: IssuanceStepKey | RedemptionStepKey;
  title: string; // plain words, e.g. "Officers approve"
  state: StepState;
  startedAt: IsoTime | null;
  finishedAt: IsoTime | null;
  actor: Actor | null;
  /** One plain sentence on what happened or what is happening. */
  detail: string | null;
  /** Who or what the step is waiting for, when state = "waiting". */
  waitingFor: string | null;
  checks: CheckResult[] | null; // only on "checks"
  refs: StepRef[];
}

export type Lane = "partner" | "bank" | "issuer" | "officers" | "chain" | "wallet";

/** One arrow in the technical swim-lane view, in time order. */
export interface FlowMessage {
  seq: number; // the event seq it was derived from
  at: IsoTime;
  from: Lane;
  to: Lane;
  label: string; // short: "POST /v1/mints", "Bank notice (signed)", "attestReserves()", "mint() tx", "Webhook mint.completed"
  ref: StepRef | null;
}

export interface FlowView {
  id: string;
  kind: FlowKind;
  partner: { id: string; name: string };
  amountCents: Cents;
  walletAddress: Hex;
  status: MintRequest["status"] | Redemption["status"];
  createdAt: IsoTime;
  completedAt: IsoTime | null;
  failureReason: string | null;
  steps: FlowStep[]; // always all steps of the kind, in order
  messages: FlowMessage[];
  token: { symbol: string; name: string };
  chain: { name: string; explorerTxUrl: string | null; isLocalDevnet: boolean };
  depositInstructions: DepositInstructions | null; // issuance only, while awaiting funds
  /** The partner API call that created the flow, if any. */
  request: ApiRequestRecord | null;
  webhooks: WebhookDelivery[];
  lastSeq: number;
}

/* ───────────────────────── Officer and admin logins ───────────────────────── */

export type StaffRole = "treasury" | "compliance" | "admin";

/** What a browser needs to act as the demo partner at once. Test credentials: scripts/demo-data.mjs makes them. */
export interface PresenterPartner {
  partnerId: string;
  name: string;
  apiKey: string;
  bankBaseUrl: string;
  bankAccountId: string;
  bankSecret: string;
  wallet: { address: Hex; privateKey: Hex; createdAt: IsoTime };
  loadedAt?: IsoTime;
}

export interface StaffUser {
  id: string;
  username: string;
  displayName: string;
  roles: StaffRole[]; // treasury and compliance are approver ids; admin manages partners and controls
}

/**
 * POST /api/auth/login   { username, password } -> { token: string; user: StaffUser; expiresAt: IsoTime }
 * GET  /api/auth/me      -> { user: StaffUser }
 * POST /api/auth/logout  -> { ok: true }
 * Staff calls send `Authorization: Bearer <token>`. SSE endpoints accept `?access_token=<token>` instead,
 * because the browser's EventSource cannot set headers.
 *
 * Presenter kit (only when the issuer has PRESENTER_CODE set; every call sends it as `x-presenter-code`).
 * One secret for whoever presents the demo, instead of every staff password and the demo partner's key:
 * GET  /api/presenter/kit       -> { logins: StaffUser[]; partner: PresenterPartner | null }
 * POST /api/presenter/login     { username } -> { token, user, expiresAt }   an ordinary staff session
 * POST /api/presenter/partner   PresenterPartner -> { ok: true }             saved by the demo-data script
 * Without PRESENTER_CODE these answer 404. A wrong code answers 401 invalid_presenter_code.
 *
 * Approvals (any staff with the matching role; the approver id comes from the session, never the body):
 * GET  /api/approvals                              -> { mints: MintRequest[]; redemptions: Redemption[] }  awaiting approval
 * POST /api/mint-requests/:id/approve              {} -> { mintRequest }
 * POST /api/mint-requests/:id/reject               { reason } -> { mintRequest }
 * POST /api/redemptions/:id/approve                {} -> { redemption }
 * POST /api/redemptions/:id/reject                 { reason } -> { redemption }
 * A user holding both treasury and compliance roles still counts once per request.
 *
 * Admin only:
 * POST /api/partners                               CreatePartnerBody -> 201 PartnerCredentials   (shown once)
 * GET  /api/partners                               -> { partners: Partner[] }
 * POST /api/partners/:id/api-keys                  -> 201 { apiKey: string; prefix: string }   (rotates: old keys stop working)
 * POST /api/controls/*, POST /api/guards/*         as in types.ts, now admin only
 *
 * Any staff: GET /api/state, GET /api/events/stream.
 *
 * Presenter mode (local `npm run demo` only, env DEMO_PRESENTER_MODE=1): the old per-approver
 * `x-approver-token` header and an `x-admin-token` header are also accepted, so the showroom page works
 * without logins as it does today. Never enabled on a hosted deployment.
 */
export interface CreatePartnerBody {
  name: string;
  country: string;
  walletAddress?: Hex; // optional first wallet, screened like POST /v1/wallets
  limits?: Partial<SandboxLimits>;
}

export interface PartnerCredentials {
  partner: Partner;
  apiKey: string; // "vsk_test_..." shown once; stored hashed
  bank: { baseUrl: string; accountId: string; accountSecret: string }; // the partner's sandbox bank login, shown once
}

/* ───────────────────────── Health of signing keys ───────────────────────── */

export interface KeyHealth {
  role: "admin" | "masterMinter" | "minter" | "pauser" | "compliance" | "attestor";
  address: Hex;
  balanceWei: string; // decimal string
  balanceEth: string; // formatted, 6 decimals
  low: boolean; // below LOW_GAS_WEI (default 0.005 ETH) on a public chain; always false on the local devnet
}

/* ───────────────────────── Web app environment (set by scripts/dev.mjs or the deploy kit) ───────────────────────── */

/**
 * VITE_ISSUER_URL         issuer base URL
 * VITE_BANK_URL           sandbox bank base URL
 * VITE_PRESENTER_MODE     "1" only for local `npm run demo`
 * VITE_APPROVER_TOKENS    presenter mode only: JSON { treasury: "...", compliance: "..." }
 * VITE_ADMIN_TOKEN        presenter mode only
 * VITE_PRESENTER_CODE     local `npm run demo` only: the issuer's PRESENTER_CODE, for one-click sign-in from the start
 *
 * Web routes: /  (front page)   /demo  (guided demo)   /console  (issuer console)   /partner  (partner portal)   /flows/:id?t=  (tracker)
 */
export type WebRoute = "/" | "/demo" | "/start" | "/console" | "/partner" | "/flows/:id";
