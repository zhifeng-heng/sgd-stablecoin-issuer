/**
 * Shared contract between the issuer service, the sandbox bank and the web app.
 * Types only: nothing here exists at runtime, so every import must be `import type`.
 *
 * Money convention: every fiat and token amount crosses the API as integer SGD cents
 * (`Cents`). The token has 6 decimals, so 1 cent = 10_000 token base units.
 */

export type Cents = number;
export type Hex = `0x${string}`;
export type IsoTime = string;

import type { ApiRequestRecord, KeyHealth, PartnerWallet, WebhookDelivery } from "./api-v1";

/* ───────────────────────── Configuration ───────────────────────── */

export interface TokenInfo {
  name: string; // e.g. "Vanda SGD"
  symbol: string; // e.g. "VSGD"
  decimals: number; // 6
  address: Hex;
  currency: "SGD";
}

export interface ChainInfo {
  id: number;
  name: string;
  rpcUrl: string; // reachable from the browser, used for direct chain reads
  isLocalDevnet: boolean;
  blockTimeSeconds: number; // may be fractional, e.g. 0.2 on a fast L2
  confirmations: number; // blocks waited after inclusion before a step counts as done (1 on the local devnet)
  explorerTxUrl: string | null; // e.g. "https://sepolia.basescan.org/tx/" on Base Sepolia
  explorerAddressUrl: string | null; // e.g. "https://sepolia.basescan.org/address/"
}

/** One key per duty. Each is a different address on-chain. */
export interface RoleAddresses {
  admin: Hex;
  masterMinter: Hex; // sets the minter's allowance
  minter: Hex; // hot key that mints and burns, capped by allowance; also the permit spender for redemptions
  pauser: Hex;
  compliance: Hex; // freeze / unfreeze
  attestor: Hex; // posts the reserve figure on-chain
}

export interface Approver {
  id: string; // e.g. "treasury", "compliance"
  label: string; // e.g. "Treasury officer"
}

export interface PolicyInfo {
  /** Mints above this need two different approvers. At or below it, one. */
  dualApprovalThresholdCents: Cents;
  minMintCents: Cents;
  maxMintCents: Cents;
  /** Mints at or below this are approved by a written policy rule, recorded as approver "policy". 0 disables. */
  autoApproveMaxCents: Cents;
  /** Redemptions above this need one approval from `redemptionApproverId` before coins are burned. */
  redemptionApprovalThresholdCents: Cents;
  redemptionApproverId: string; // "treasury"
  /** Unpaid mint intents expire after this many seconds. */
  mintIntentTtlSeconds: number;
  approvers: Approver[];
}

export interface SanctionsListInfo {
  loaded: boolean;
  source: string; // "OFAC SDN"
  url: string;
  fetchedAt: IsoTime | null;
  entryCount: number;
  cryptoAddressCount: number;
}

/** One person, company, vessel or aircraft on the sanctions list, as the list browser shows it. */
export interface SanctionsEntry {
  /** OFAC's own entry number. */
  id: number;
  name: string;
  type: "individual" | "entity" | "vessel" | "aircraft";
  /** Sanctions programmes, e.g. "CYBER2, DPRK3". */
  program: string;
  /** Other names it is listed under (a.k.a., f.k.a.), at most a few. */
  aliases: string[];
  aliasCount: number;
  /** Crypto addresses OFAC lists for it; `symbol` as OFAC writes it (XBT, ETH, USDT, TRX…). */
  wallets: { symbol: string; address: string }[];
}

/** A page of the list browser: GET /api/sanctions/list?q=&crypto=1&offset=&limit= */
export interface SanctionsPage {
  list: SanctionsListInfo;
  query: string;
  cryptoOnly: boolean;
  total: number;
  /** Entries on the list with at least one crypto address. */
  withCrypto: number;
  offset: number;
  entries: SanctionsEntry[];
}

/** Honest statement of what is a sandbox stand-in. Shown in the UI. */
export interface SandboxNotice {
  area: "bank" | "chain" | "identity" | "keys";
  text: string;
}

export interface AppConfig {
  brand: { issuerName: string; coinName: string };
  token: TokenInfo;
  chain: ChainInfo;
  roles: RoleAddresses;
  policy: PolicyInfo;
  bank: { name: string; baseUrl: string; trustAccountId: string };
  sanctions: SanctionsListInfo;
  notices: SandboxNotice[];
}

/* ───────────────────────── Customers ───────────────────────── */

export interface ScreeningHit {
  listedName: string;
  program: string;
  score: number; // 0..1
}

export interface ScreeningResult {
  checkedAt: IsoTime;
  list: string; // "OFAC SDN"
  listEntryCount: number;
  cryptoAddressCount: number;
  nameChecked: string;
  nameHits: ScreeningHit[];
  walletChecked: Hex;
  walletHit: boolean;
  walletListedName: string | null;
  outcome: "clear" | "hit";
}

export type CustomerStatus = "screening" | "active" | "blocked";

export interface Customer {
  id: string;
  legalName: string;
  country: string;
  walletAddress: Hex; // first registered wallet, kept for the showroom
  /** Every wallet registered by this customer / partner, including walletAddress. */
  wallets: PartnerWallet[];
  /** The customer's own account at the sandbox bank. Redemption payouts go here. */
  bankAccountId: string;
  /** Unique deposit number that routes to the issuer's trust account. Null until active. */
  virtualAccountNumber: string | null;
  status: CustomerStatus;
  screening: ScreeningResult | null;
  createdAt: IsoTime;
}

/* ───────────────────────── Mint and redeem ───────────────────────── */

export type MintStatus =
  | "awaiting_funds" // intent created through the partner API, no money yet
  | "expired" // intent passed its expiry with no money received
  | "funds_received"
  | "awaiting_approval"
  | "approved"
  | "attesting"
  | "minting"
  | "completed"
  | "rejected"
  | "failed";

export interface ApprovalRecord {
  approverId: string; // an approver id, or "policy" for an automatic approval under autoApproveMaxCents
  approverLabel: string; // "Treasury officer", "Compliance officer", "Policy: auto-approve up to S$1,000.00"
  at: IsoTime;
}

export interface CheckResult {
  name: string; // "Partner is active", "Wallet not sanctioned", "Within mint limits", "Minter allowance sufficient"
  ok: boolean;
  detail: string;
}

export interface MintRequest {
  id: string;
  customerId: string;
  amountCents: Cents;
  status: MintStatus;
  bankTxnId: string | null; // null while awaiting_funds / expired
  /** Amount asked for in the intent; null when money arrived without an intent (deposit to the standing virtual account). */
  requestedAmountCents: Cents | null;
  walletAddress: Hex; // destination wallet, one of the partner's active wallets
  reference: string | null; // payment reference the partner must quote on its bank transfer; null without an intent
  expiresAt: IsoTime | null;
  approvalMode: "policy" | "officers" | null; // set once funds are received
  trackingUrl: string; // public flow-tracker link, carries its own access token
  checks: CheckResult[];
  requiredApprovals: number;
  approvals: ApprovalRecord[];
  attestationTxHash: Hex | null;
  mintTxHash: Hex | null;
  mintBlockNumber: number | null;
  failureReason: string | null;
  createdAt: IsoTime;
  completedAt: IsoTime | null;
}

/**
 * Order: requested -> tokens_received (coins held by the issuer) -> [awaiting_approval -> approved] -> burned
 *        -> paid_out -> completed.  A rejection returns the held coins to the wallet: -> rejected.
 */
export type RedemptionStatus =
  | "requested"
  | "tokens_received"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "burned"
  | "paid_out"
  | "completed"
  | "failed";

export interface Redemption {
  id: string;
  customerId: string;
  amountCents: Cents;
  status: RedemptionStatus;
  collectTxHash: Hex | null; // permit + transferFrom into the minter's address
  walletAddress: Hex;
  payoutAccountId: string; // the partner's bank account that receives the cash
  requiredApprovals: number; // 0 or 1
  approvals: ApprovalRecord[];
  returnTxHash: Hex | null; // coins sent back to the wallet after a rejection
  trackingUrl: string;
  burnTxHash: Hex | null;
  burnBlockNumber: number | null;
  bankTxnId: string | null; // payout from the trust account
  failureReason: string | null;
  createdAt: IsoTime;
  completedAt: IsoTime | null;
}

/** EIP-2612 permit signed in the customer's wallet. Spender is `roles.minter`. */
export interface PermitSignature {
  deadline: number; // unix seconds
  v: number;
  r: Hex;
  s: Hex;
}

/* ───────────────────────── Ledger, reserves, chain ───────────────────────── */

export interface LedgerLine {
  accountCode: string;
  accountName: string;
  debitCents: Cents;
  creditCents: Cents;
}

export interface LedgerEntry {
  id: string;
  at: IsoTime;
  flowId: string | null;
  description: string;
  lines: LedgerLine[]; // debits always equal credits
}

export interface LedgerAccount {
  code: string;
  name: string;
  type: "asset" | "liability";
  balanceCents: Cents; // natural-side balance
}

export interface LedgerSummary {
  accounts: LedgerAccount[];
  entries: LedgerEntry[]; // newest first, capped
}

export interface TokenStats {
  totalSupplyCents: Cents;
  attestedReservesCents: Cents;
  attestedAt: IsoTime | null;
  minterAllowanceCents: Cents;
  paused: boolean;
}

export interface Holder {
  address: Hex;
  balanceCents: Cents;
  frozen: boolean;
  customerId: string | null;
}

/**
 * Three independent sources compared: the bank's own statement, our ledger, and the chain.
 * Balanced when bankReserve = onchainSupply + pendingMint + pendingPayout.
 */
export interface Reconciliation {
  checkedAt: IsoTime;
  blockNumber: number;
  bankReserveCents: Cents; // read from the bank API
  ledgerLiabilityCents: Cents; // tokens outstanding per our ledger
  onchainSupplyCents: Cents; // totalSupply() read from the chain
  pendingMintCents: Cents; // cash received, tokens not yet minted
  pendingPayoutCents: Cents; // tokens burned, cash not yet paid out
  status: "balanced" | "break";
  note: string;
}

export interface BlockInfo {
  number: number;
  hash: Hex;
  timestamp: number; // unix seconds
  txCount: number;
  txHashes: Hex[];
}

/* ───────────────────────── Live events ───────────────────────── */

/**
 * Every event is emitted only after the real step it describes has happened
 * (database commit, verified webhook, mined transaction). The UI animates from these
 * and from nothing else.
 */
export interface EventMap {
  /**
   * On the local devnet: every block. On a fast public chain: every block that holds one of our
   * transactions, plus the latest head at most once per `blockTimeSeconds` (min 2s), so the stream stays readable.
   */
  "chain.block": BlockInfo;

  "customer.created": { customer: Customer };
  "screening.completed": { customerId: string; result: ScreeningResult };
  "customer.activated": { customer: Customer };
  "customer.blocked": { customer: Customer };

  /** Webhook from the bank received and its signature verified. */
  "bank.deposit.received": {
    mintRequestId: string;
    customerId: string;
    amountCents: Cents;
    bankTxnId: string;
    virtualAccountNumber: string;
    trustBalanceCents: Cents;
  };
  "ledger.posted": { entry: LedgerEntry };
  "mint.checks.completed": { mintRequestId: string; checks: CheckResult[]; passed: boolean };
  "mint.awaiting_approval": { mintRequest: MintRequest };
  "mint.approval.recorded": { mintRequestId: string; approverId: string; approvals: number; required: number };
  /** Reserve figure posted on-chain by the attestor key and mined. */
  "attestation.confirmed": {
    mintRequestId: string | null;
    attestedReservesCents: Cents;
    bankBalanceCents: Cents;
    txHash: Hex;
    blockNumber: number;
  };
  "mint.tx.submitted": { mintRequestId: string; txHash: Hex; minter: Hex; to: Hex; amountCents: Cents };
  "mint.tx.confirmed": {
    mintRequestId: string;
    txHash: Hex;
    blockNumber: number;
    gasUsed: string;
    totalSupplyCents: Cents;
    minterAllowanceCents: Cents;
  };
  "mint.completed": { mintRequest: MintRequest };
  "mint.rejected": { mintRequest: MintRequest; refundBankTxnId: string | null };
  "mint.failed": { mintRequestId: string; reason: string };
  /** Intent created through the partner API. */
  "mint.created": { mintRequest: MintRequest };
  "mint.expired": { mintRequest: MintRequest };

  "redeem.requested": { redemption: Redemption };
  "redeem.tokens.received": { redemptionId: string; txHash: Hex; blockNumber: number; amountCents: Cents };
  "redeem.burn.confirmed": { redemptionId: string; txHash: Hex; blockNumber: number; totalSupplyCents: Cents };
  "redeem.payout.sent": {
    redemptionId: string;
    bankTxnId: string;
    amountCents: Cents;
    toAccountId: string;
    trustBalanceCents: Cents;
  };
  "redeem.completed": { redemption: Redemption };
  "redeem.failed": { redemptionId: string; reason: string };
  "redeem.awaiting_approval": { redemption: Redemption };
  "redeem.approval.recorded": { redemptionId: string; approverId: string; approvals: number; required: number };
  "redeem.rejected": { redemption: Redemption; returnTxHash: Hex | null };

  "partner.created": { partnerId: string; name: string };
  "wallet.activated": { partnerId: string; wallet: PartnerWallet };
  "wallet.blocked": { partnerId: string; wallet: PartnerWallet };
  /** A mutating partner API call (POST / DELETE) was handled. GETs go to the request log only. */
  "api.request": { request: ApiRequestRecord };
  /** A signed webhook to a partner endpoint got a 2xx, or failed one attempt. */
  "webhook.delivered": { delivery: WebhookDelivery };
  "webhook.failed": { delivery: WebhookDelivery };

  "control.frozen": { address: Hex; txHash: Hex; blockNumber: number };
  "control.unfrozen": { address: Hex; txHash: Hex; blockNumber: number };
  "control.paused": { txHash: Hex; blockNumber: number };
  "control.unpaused": { txHash: Hex; blockNumber: number };
  "control.allowance.set": { minterAllowanceCents: Cents; txHash: Hex; blockNumber: number };

  /** A mint beyond attested reserves was sent to the chain and the contract refused it. */
  "guard.unbacked_mint.rejected": {
    attemptedCents: Cents;
    attestedReservesCents: Cents;
    totalSupplyCents: Cents;
    revertReason: string;
    txHash: Hex | null; // the reverted transaction, when it was broadcast
    blockNumber: number | null;
  };

  "recon.completed": { recon: Reconciliation };
}

export type EventType = keyof EventMap;

export type DemoEvent = {
  [K in EventType]: {
    seq: number; // strictly increasing, also the SSE id
    at: IsoTime;
    type: K;
    flowId: string | null; // mint request id or redemption id when the event belongs to a flow
    data: EventMap[K];
  };
}[EventType];

/* ───────────────────────── Issuer API (http://localhost:4000) ───────────────────────── */

export interface AppState {
  config: AppConfig;
  token: TokenStats;
  bank: { trustBalanceCents: Cents; asOf: IsoTime };
  customers: Customer[];
  mintRequests: MintRequest[]; // newest first
  redemptions: Redemption[]; // newest first
  holders: Holder[];
  recon: Reconciliation;
  ledger: LedgerSummary;
  latestBlock: BlockInfo;
  recentEvents: DemoEvent[]; // oldest first, capped, excludes chain.block
  /** Gas balance of each signing key. On a public chain someone has to top these up. */
  keys: KeyHealth[];
  lastSeq: number;
}

/**
 * GET  /api/state                         -> AppState
 * GET  /api/events/stream?since=<seq>     -> text/event-stream of DemoEvent (id = seq)
 * POST /api/customers                     CreateCustomerBody -> { customer, storyKey? }   (screening follows as events)
 *                                         Without x-story-key a guided-demo story opens and storyKey comes back once;
 *                                         with it the partner joins that story.
 *
 * Guided-demo stories (no login; services/issuer/src/story.ts). x-story-key, or ?story= on the stream,
 * gives power over the story's own partners only:
 * GET  /api/story/state                   -> AppState cut to the issuer-wide totals and the story's own partners
 * GET  /api/story/stream?since=&story=    -> the story's events, the shared issuer-wide ones and new blocks
 * POST /api/mint-requests/:id/approve, /api/redemptions/:id/approve   { approverId } as that officer, own partners only
 * POST /api/controls/freeze, /unfreeze    { address } of an own partner's wallet
 * POST /api/guards/unbacked-mint          a few times a minute per story
 * POST /api/mint-requests/:id/approve     ApproveBody, header x-approver-token -> { mintRequest }
 * POST /api/mint-requests/:id/reject      RejectBody,  header x-approver-token -> { mintRequest }
 * POST /api/redemptions                   CreateRedemptionBody -> { redemption }
 * POST /api/controls/freeze               { address } -> { txHash }
 * POST /api/controls/unfreeze             { address } -> { txHash }
 * POST /api/controls/pause                {} -> { txHash }
 * POST /api/controls/unpause              {} -> { txHash }
 * POST /api/controls/minter-allowance     { allowanceCents } -> { txHash }
 * POST /api/guards/unbacked-mint          { amountCents } -> EventMap["guard.unbacked_mint.rejected"]
 * GET  /api/sanctions/sample-listed-wallet -> { address, listedName }  (a real address from the loaded list)
 * POST /webhooks/bank                     signed by the bank, not called by the web app
 *
 * Errors: non-2xx with body ApiError.
 */
export interface ApiError {
  error: string; // machine code, e.g. "approver_already_approved"
  message: string; // plain sentence
}

export interface CreateCustomerBody {
  legalName: string;
  country: string;
  walletAddress: Hex;
  bankAccountId: string;
}

export interface ApproveBody {
  approverId: string;
}

export interface RejectBody {
  approverId: string;
  reason: string;
}

export interface CreateRedemptionBody {
  customerId: string;
  amountCents: Cents;
  permit: PermitSignature;
}

/* ───────────────────────── Sandbox bank API (http://localhost:4100) ───────────────────────── */

export interface BankAccount {
  id: string;
  ownerName: string;
  balanceCents: Cents;
}

export interface BankTxn {
  id: string;
  at: IsoTime;
  fromAccountId: string;
  toAccountId: string;
  amountCents: Cents;
  reference: string;
  virtualAccountNumber: string | null;
}

/**
 * Customer-side calls made by the web app, acting as the customer's own banking app:
 *
 * POST /accounts                      { ownerName } -> { account, accountSecret }
 * POST /accounts/:id/sandbox-fund     { amountCents }, header x-account-secret -> { account, txn }
 *                                     (test money from the sandbox's external-world account)
 * GET  /accounts/:id                  header x-account-secret -> { account }
 * POST /transfers                     BankTransferBody, header x-account-secret (of the sender) -> { txn }
 *
 * Issuer-side calls use `Authorization: Bearer <BANK_API_KEY>` and are not called by the web app.
 */
export interface BankTransferBody {
  fromAccountId: string;
  toVirtualAccountNumber?: string;
  toAccountId?: string;
  amountCents: Cents;
  reference: string;
}
