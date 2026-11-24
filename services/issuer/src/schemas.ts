/**
 * zod schemas: request bodies (validated on every call) and response shapes (for the OpenAPI document).
 * Response schemas mirror shared/types.ts and shared/api-v1.ts and are registered by name, so the
 * generated document refers to them as #/components/schemas/<Name>.
 */
import { z } from "zod";

export const MAX_CENTS = 10_000_000_000_000; // S$100bn: far inside safe-integer range even as token base units

/* ───────────── Building blocks ───────────── */

const text = (max: number) => z.string().trim().min(1).max(max);
export const cents = z.number().int().positive().max(MAX_CENTS);
export const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x address of 40 hex characters")
  .meta({ example: "0x8ba1f109551bD432803012645Ac136ddd64DBA72" });
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be 32 bytes of hex");
const permit = z.object({
  deadline: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).meta({ description: "Unix seconds" }),
  v: z.number().int().min(0).max(28),
  r: bytes32,
  s: bytes32,
});

/* ───────────── Request bodies ───────────── */

export const createCustomerBody = z.object({
  legalName: text(200),
  country: text(60),
  walletAddress: address,
  bankAccountId: text(100),
});
export const approveBody = z.object({ approverId: text(60).optional() });
export const rejectBody = z.object({ approverId: text(60).optional(), reason: text(500) });
export const createRedemptionBody = z.object({ customerId: text(100), amountCents: cents, permit });
export const addressBody = z.object({ address });
export const allowanceBody = z.object({ allowanceCents: z.number().int().min(0).max(MAX_CENTS) });
export const guardBody = z.object({ amountCents: cents });
export const loginBody = z.object({ username: text(60), password: z.string().min(1).max(500) });
export const presenterLoginBody = z.object({ username: text(60) });
/** What a browser needs to act as the demo partner at once (scripts/demo-data.mjs makes it). */
export const presenterPartnerBody = z.object({
  partnerId: text(100),
  name: text(200),
  apiKey: text(200),
  bankBaseUrl: z.string().url().max(300),
  bankAccountId: text(100),
  bankSecret: text(200),
  wallet: z.object({ address, privateKey: bytes32, createdAt: text(40) }),
  loadedAt: text(40).optional(),
});
export const createPartnerBody = z.object({
  name: text(200),
  country: text(60),
  walletAddress: address.optional(),
  limits: z
    .object({
      maxOutstandingCents: z.number().int().min(0).max(MAX_CENTS).optional(),
      maxFlowsPerDay: z.number().int().min(0).max(100_000).optional(),
    })
    .optional(),
});

export const createWalletBody = z.object({
  address,
  label: z.string().trim().max(100).optional(),
});
export const createMintBody = z.object({
  amountCents: cents.meta({ description: "Integer SGD cents", example: 50_000 }),
  walletAddress: address.meta({ description: "One of the partner's active wallets" }),
});
export const createRedemptionV1Body = z.object({
  walletAddress: address,
  amountCents: cents.meta({ example: 30_000 }),
  permit: permit.meta({ description: "EIP-2612 permit signed by walletAddress; spender = permitSpender from /v1/config, value = amountCents × 10,000" }),
});
export const createWebhookEndpointBody = z.object({ url: z.string().trim().min(1).max(2_000).meta({ example: "https://partner.example.com/vanda-webhooks" }) });

export const webhookEvent = z.object({
  id: text(100),
  type: z.string(),
  createdAt: z.string(),
  data: z.object({
    accountId: z.string(),
    txn: z.object({
      id: text(100),
      at: z.string(),
      fromAccountId: z.string(),
      toAccountId: z.string(),
      amountCents: cents,
      reference: z.string(),
      virtualAccountNumber: z.string().nullable(),
    }),
    virtualAccount: z.object({ number: z.string(), reference: z.string() }).nullable(),
    balanceAfterCents: z.number().int(),
  }),
});

/* ───────────── Response shapes (documentation) ───────────── */

export const docs = z.registry<{ id: string; description?: string }>();
function named<T extends z.ZodType>(id: string, schema: T, description?: string): T {
  docs.add(schema, { id, ...(description ? { description } : {}) });
  return schema;
}

const iso = z.string().meta({ format: "date-time" });
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const centsOut = z.number().int().meta({ description: "Integer SGD cents" });

export const ApiErrorSchema = named(
  "ApiError",
  z.object({ error: z.string().meta({ example: "wallet_not_active" }), message: z.string() }),
  "Every non-2xx answer. `error` is a machine code, `message` a plain sentence.",
);

const ScreeningHit = named("ScreeningHit", z.object({ listedName: z.string(), program: z.string(), score: z.number() }));
const ScreeningResult = named(
  "ScreeningResult",
  z.object({
    checkedAt: iso,
    list: z.string(),
    listEntryCount: z.number().int(),
    cryptoAddressCount: z.number().int(),
    nameChecked: z.string(),
    nameHits: z.array(ScreeningHit),
    walletChecked: hex,
    walletHit: z.boolean(),
    walletListedName: z.string().nullable(),
    outcome: z.enum(["clear", "hit"]),
  }),
);
export const PartnerWalletSchema = named(
  "PartnerWallet",
  z.object({
    address: hex,
    label: z.string().nullable(),
    status: z.enum(["screening", "active", "blocked"]),
    screening: ScreeningResult.nullable(),
    createdAt: iso,
  }),
);
const SandboxLimits = named(
  "SandboxLimits",
  z.object({ maxOutstandingCents: centsOut, maxFlowsPerDay: z.number().int() }),
  "Caps that keep a public sandbox from being drained of test gas.",
);
export const PartnerSchema = named(
  "Partner",
  z.object({
    id: z.string(),
    name: z.string(),
    country: z.string(),
    status: z.enum(["screening", "active", "blocked"]),
    wallets: z.array(PartnerWalletSchema),
    bank: z.object({ bankName: z.string(), accountId: z.string(), standingVirtualAccountNumber: z.string().nullable() }),
    limits: SandboxLimits,
    createdAt: iso,
  }),
);
const CheckResult = named("CheckResult", z.object({ name: z.string(), ok: z.boolean(), detail: z.string() }));
const ApprovalRecord = named(
  "ApprovalRecord",
  z.object({
    approverId: z.string().meta({ description: '"treasury", "compliance", or "policy" for an automatic approval' }),
    approverLabel: z.string(),
    at: iso,
  }),
);
const DepositInstructions = named(
  "DepositInstructions",
  z.object({
    bankName: z.string(),
    bankBaseUrl: z.string(),
    virtualAccountNumber: z.string(),
    reference: z.string().meta({ description: "Must be quoted as the transfer reference", example: "VSGD-7K2M9QX4TB" }),
    amountCents: centsOut,
    expiresAt: iso,
  }),
);
const mintStatus = z.enum(["awaiting_funds", "expired", "funds_received", "awaiting_approval", "approved", "attesting", "minting", "completed", "rejected", "failed"]);
export const MintViewSchema = named(
  "MintView",
  z.object({
    id: z.string(),
    customerId: z.string(),
    amountCents: centsOut.meta({ description: "Requested amount until funds arrive, then the amount actually received" }),
    status: mintStatus,
    bankTxnId: z.string().nullable(),
    requestedAmountCents: centsOut.nullable(),
    walletAddress: hex,
    reference: z.string().nullable(),
    expiresAt: iso.nullable(),
    approvalMode: z.enum(["policy", "officers"]).nullable(),
    trackingUrl: z.string().meta({ description: "Public tracker link; carries its own access token" }),
    checks: z.array(CheckResult),
    requiredApprovals: z.number().int(),
    approvals: z.array(ApprovalRecord),
    attestationTxHash: hex.nullable(),
    mintTxHash: hex.nullable(),
    mintBlockNumber: z.number().int().nullable(),
    failureReason: z.string().nullable(),
    createdAt: iso,
    completedAt: iso.nullable(),
    depositInstructions: DepositInstructions.nullable(),
  }),
  "A mint as the partner API returns it: the full mint request plus how to pay.",
);
export const RedemptionSchema = named(
  "Redemption",
  z.object({
    id: z.string(),
    customerId: z.string(),
    amountCents: centsOut,
    status: z.enum(["requested", "tokens_received", "awaiting_approval", "approved", "rejected", "burned", "paid_out", "completed", "failed"]),
    collectTxHash: hex.nullable(),
    walletAddress: hex,
    payoutAccountId: z.string(),
    requiredApprovals: z.number().int().meta({ description: "0 or 1" }),
    approvals: z.array(ApprovalRecord),
    returnTxHash: hex.nullable(),
    trackingUrl: z.string(),
    burnTxHash: hex.nullable(),
    burnBlockNumber: z.number().int().nullable(),
    bankTxnId: z.string().nullable(),
    failureReason: z.string().nullable(),
    createdAt: iso,
    completedAt: iso.nullable(),
  }),
);
export const WebhookEndpointSchema = named("WebhookEndpoint", z.object({ id: z.string(), url: z.string(), createdAt: iso }));
const webhookEventType = z.enum([
  "wallet.activated",
  "wallet.blocked",
  "mint.created",
  "mint.funds_received",
  "mint.awaiting_approval",
  "mint.completed",
  "mint.rejected",
  "mint.failed",
  "mint.expired",
  "redemption.created",
  "redemption.awaiting_approval",
  "redemption.completed",
  "redemption.rejected",
  "redemption.failed",
]);
export const WebhookDeliverySchema = named(
  "WebhookDelivery",
  z.object({
    id: z.string(),
    endpointId: z.string(),
    endpointHost: z.string(),
    eventType: webhookEventType,
    flowId: z.string().nullable(),
    attempts: z.number().int(),
    lastStatusCode: z.number().int().nullable(),
    lastError: z.string().nullable(),
    lastAttemptAt: iso.nullable(),
    deliveredAt: iso.nullable(),
    nextAttemptAt: iso.nullable(),
  }),
);
export const WebhookPayloadSchema = named(
  "WebhookPayload",
  z.object({
    id: z.string(),
    type: webhookEventType,
    createdAt: iso,
    data: z.object({ mint: MintViewSchema.optional(), redemption: RedemptionSchema.optional(), wallet: PartnerWalletSchema.optional() }),
  }),
  'POSTed to every webhook endpoint. Headers: x-vanda-event-id, x-vanda-timestamp (unix seconds), x-vanda-signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}" with the endpoint secret>.',
);
export const ApiRequestRecordSchema = named(
  "ApiRequestRecord",
  z.object({
    id: z.string(),
    at: iso,
    partnerId: z.string(),
    method: z.string(),
    path: z.string(),
    statusCode: z.number().int(),
    durationMs: z.number().int(),
    idempotencyKey: z.string().nullable(),
    body: z.unknown().meta({ description: "Request body with secrets removed; null for GET" }),
    flowId: z.string().nullable(),
    errorCode: z.string().nullable(),
  }),
);
const StepRef = named(
  "StepRef",
  z.object({
    kind: z.enum(["tx", "block", "bank_txn", "ledger_entry", "api_request", "webhook"]),
    label: z.string(),
    value: z.string(),
    url: z.string().nullable(),
  }),
);
const Actor = named(
  "Actor",
  z.object({ kind: z.enum(["partner", "bank", "issuer", "officer", "policy", "chain", "wallet"]), label: z.string() }),
);
const FlowStep = named(
  "FlowStep",
  z.object({
    key: z.string(),
    title: z.string(),
    state: z.enum(["pending", "active", "waiting", "done", "failed", "skipped"]),
    startedAt: iso.nullable(),
    finishedAt: iso.nullable(),
    actor: Actor.nullable(),
    detail: z.string().nullable(),
    waitingFor: z.string().nullable(),
    checks: z.array(CheckResult).nullable(),
    refs: z.array(StepRef),
  }),
);
const lane = z.enum(["partner", "bank", "issuer", "officers", "chain", "wallet"]);
const FlowMessage = named(
  "FlowMessage",
  z.object({ seq: z.number().int(), at: iso, from: lane, to: lane, label: z.string(), ref: StepRef.nullable() }),
);
export const FlowViewSchema = named(
  "FlowView",
  z.object({
    id: z.string(),
    kind: z.enum(["issuance", "redemption"]),
    partner: z.object({ id: z.string(), name: z.string() }),
    amountCents: centsOut,
    walletAddress: hex,
    status: z.string(),
    createdAt: iso,
    completedAt: iso.nullable(),
    failureReason: z.string().nullable(),
    steps: z.array(FlowStep),
    messages: z.array(FlowMessage),
    token: z.object({ symbol: z.string(), name: z.string() }),
    chain: z.object({ name: z.string(), explorerTxUrl: z.string().nullable(), isLocalDevnet: z.boolean() }),
    depositInstructions: DepositInstructions.nullable(),
    request: ApiRequestRecordSchema.nullable(),
    webhooks: z.array(WebhookDeliverySchema),
    lastSeq: z.number().int(),
  }),
  "Everything the public tracker shows, derived from persisted events and records.",
);
const Approver = named("Approver", z.object({ id: z.string(), label: z.string() }));
export const PublicConfigSchema = named(
  "PublicConfig",
  z.object({
    brand: z.object({ issuerName: z.string(), coinName: z.string() }),
    token: z.object({ name: z.string(), symbol: z.string(), decimals: z.number().int(), address: hex, currency: z.literal("SGD") }),
    chain: z.object({
      id: z.number().int(),
      name: z.string(),
      rpcUrl: z.string(),
      isLocalDevnet: z.boolean(),
      blockTimeSeconds: z.number(),
      confirmations: z.number().int(),
      explorerTxUrl: z.string().nullable(),
      explorerAddressUrl: z.string().nullable(),
    }),
    permitSpender: hex.meta({ description: "Spender for EIP-2612 permits (the minter address)" }),
    policy: z.object({
      dualApprovalThresholdCents: centsOut,
      minMintCents: centsOut,
      maxMintCents: centsOut,
      autoApproveMaxCents: centsOut,
      redemptionApprovalThresholdCents: centsOut,
      redemptionApproverId: z.string(),
      mintIntentTtlSeconds: z.number().int(),
      approvers: z.array(Approver),
    }),
    bank: z.object({ name: z.string(), baseUrl: z.string() }),
    notices: z.array(z.object({ area: z.enum(["bank", "chain", "identity", "keys"]), text: z.string() })),
  }),
);
export const DemoEventSchema = named(
  "DemoEvent",
  z.object({ seq: z.number().int(), at: iso, type: z.string(), flowId: z.string().nullable(), data: z.unknown() }),
  "One server-sent event. See shared/types.ts EventMap for every type and its data.",
);
