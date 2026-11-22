/**
 * The mint flow.
 *
 *   [partner API: intent with a payment reference -> awaiting_funds]
 *   bank webhook -> match virtual account (and reference) -> ledger (cash in, mint pending) -> funds_received
 *   -> checks -> approval: by the written policy rule (small amounts), or one officer, or two different
 *      officers above the dual threshold
 *   -> attestor posts the bank balance on-chain -> minter mints -> ledger -> reconciliation -> completed
 *
 * A deposit quoting an unknown, foreign or expired reference is sent back to the sender. A deposit to a
 * standing virtual account with no reference mints to the customer's first active wallet (the showroom).
 * What is minted is the amount actually received; requested and received are both recorded.
 *
 * Every arrow is a real step: a database commit, an HTTP call to the bank, or a mined transaction.
 * Each step persists what it did before moving on, so `advance` can pick a request up from any
 * intermediate state after a restart.
 */
import crypto from "node:crypto";
import type { TransactionReceipt } from "viem";
import type { CreateMintBody, DepositInstructions, MintView, SandboxLimits } from "../../../shared/api-v1.ts";
import type { ApprovalRecord, BankTxn, CheckResult, Hex, MintRequest, MintStatus } from "../../../shared/types.ts";
import type { App, ApproverIdentity } from "./app.ts";
import type { Attestor } from "./attestor.ts";
import type { CustomerRecord, Customers } from "./customers.ts";
import { parseWalletAddress } from "./customers.ts";
import type { Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";
import type { UnitOfWork } from "./events.ts";
import { ContractRevertError, HttpError, SanctionsUnavailableError, errorMessage } from "./errors.ts";
import { ACCOUNT, transfer } from "./ledger.ts";
import { centsToUnits, formatSgd, unitsToCents } from "./money.ts";
import type { Recon } from "./recon.ts";
import type { FlowRunner } from "./runner.ts";
import { newId, sleep } from "./util.ts";

interface PendingRefund {
  kind: "rejected" | "failed";
  by: string;
  reason: string;
  at: string;
}

export interface MintRow {
  id: string;
  customer_id: string;
  amount_cents: unknown;
  status: MintStatus;
  bank_txn_id: string | null;
  checks: unknown;
  required_approvals: number;
  attestation_tx_hash: Hex | null;
  mint_tx_hash: Hex | null;
  mint_block_number: unknown;
  failure_reason: string | null;
  pending_refund: unknown;
  refund_bank_txn_id: string | null;
  created_at: unknown;
  completed_at: unknown;
  requested_amount_cents: unknown;
  wallet_address: Hex;
  reference: string | null;
  expires_at: unknown;
  approval_mode: "policy" | "officers" | null;
  funds_received_at: unknown;
  funds_txn_at: unknown;
  funds_from_account_id: string | null;
  expired_at: unknown;
  created_via: "deposit" | "api";
  customer_va: string | null;
}

/** The body the bank signs and posts to /webhooks/bank. */
export interface BankWebhookEvent {
  id: string;
  type: string;
  createdAt: string;
  data: {
    accountId: string;
    txn: BankTxn;
    virtualAccount: { number: string; reference: string } | null;
    balanceAfterCents: number;
  };
}

const COLUMNS = [
  "id", "customer_id", "amount_cents", "status", "bank_txn_id", "checks", "required_approvals", "attestation_tx_hash",
  "mint_tx_hash", "mint_block_number", "failure_reason", "pending_refund", "refund_bank_txn_id", "created_at",
  "completed_at", "requested_amount_cents", "wallet_address", "reference", "expires_at", "approval_mode",
  "funds_received_at", "funds_txn_at", "funds_from_account_id", "expired_at", "created_via",
]
  .map((c) => `m.${c}`)
  .join(", ");
const FROM = "FROM mint_requests m JOIN customers c ON c.id = m.customer_id";
const SELECT = `SELECT ${COLUMNS}, c.virtual_account_number AS customer_va ${FROM}`;

/** Money is in the trust account for these, and no tokens exist for it yet. */
const IN_FLIGHT: MintStatus[] = ["funds_received", "awaiting_approval", "approved", "attesting", "minting"];

const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;
const optIso = (value: unknown) => (value === null || value === undefined ? null : toIso(value));

/** Crockford base32 without I, L, O, U: easy to read out and type. */
const REFERENCE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const REFERENCE_LENGTH = 10;

export class Mints {
  private readonly referencePattern: RegExp;

  constructor(
    private readonly app: App,
    private readonly runner: FlowRunner,
    private readonly customers: Customers,
    private readonly recon: Recon,
    private readonly attestor: Attestor,
  ) {
    const symbol = app.config.token.symbol.replace(/[^A-Za-z0-9]/g, "");
    this.referencePattern = new RegExp(`\\b${symbol}-[0-9A-Z]{${REFERENCE_LENGTH}}\\b`, "i");
  }

  /* ───────────── Reads ───────────── */

  private toMintRequest(row: MintRow, approvals: ApprovalRecord[]): MintRequest {
    return {
      id: row.id,
      customerId: row.customer_id,
      amountCents: toInt(row.amount_cents),
      status: row.status,
      bankTxnId: row.bank_txn_id,
      requestedAmountCents: row.requested_amount_cents === null ? null : toInt(row.requested_amount_cents),
      walletAddress: row.wallet_address,
      reference: row.reference,
      expiresAt: optIso(row.expires_at),
      approvalMode: row.approval_mode,
      trackingUrl: this.app.tracking.url(row.id),
      checks: json<CheckResult[]>(row.checks),
      requiredApprovals: row.required_approvals,
      approvals,
      attestationTxHash: row.attestation_tx_hash,
      mintTxHash: row.mint_tx_hash,
      mintBlockNumber: row.mint_block_number === null ? null : toInt(row.mint_block_number),
      failureReason: row.failure_reason,
      createdAt: toIso(row.created_at),
      completedAt: optIso(row.completed_at),
    };
  }

  async row(id: string, q: Queryable = this.app.db, forUpdate = false): Promise<MintRow> {
    const { rows } = await q.query<MintRow>(`${SELECT} WHERE m.id = $1${forUpdate ? " FOR UPDATE OF m" : ""}`, [id]);
    if (!rows[0]) throw new HttpError(404, "mint_request_not_found", `Mint request ${id} does not exist.`);
    return rows[0];
  }

  private async approvals(ids: string[], q: Queryable): Promise<Map<string, ApprovalRecord[]>> {
    const map = new Map<string, ApprovalRecord[]>();
    if (ids.length === 0) return map;
    const { rows } = await q.query<{ mint_request_id: string; approver_id: string; approver_label: string; at: unknown }>(
      "SELECT mint_request_id, approver_id, approver_label, at FROM mint_approvals WHERE mint_request_id = ANY($1::text[]) ORDER BY at",
      [ids],
    );
    for (const r of rows) {
      const list = map.get(r.mint_request_id) ?? [];
      list.push({ approverId: r.approver_id, approverLabel: r.approver_label, at: toIso(r.at) });
      map.set(r.mint_request_id, list);
    }
    return map;
  }

  /** Internal: the actor ids behind each approval (who, not which role). */
  async approvalActors(id: string, q: Queryable = this.app.db): Promise<{ actorId: string; approverId: string }[]> {
    const { rows } = await q.query<{ actor_id: string; approver_id: string }>(
      "SELECT actor_id, approver_id FROM mint_approvals WHERE mint_request_id = $1 ORDER BY at",
      [id],
    );
    return rows.map((r) => ({ actorId: r.actor_id, approverId: r.approver_id }));
  }

  async get(id: string, q: Queryable = this.app.db): Promise<MintRequest> {
    const row = await this.row(id, q);
    return this.toMintRequest(row, (await this.approvals([id], q)).get(id) ?? []);
  }

  private depositInstructions(row: MintRow): DepositInstructions | null {
    if (row.status !== "awaiting_funds" || !row.reference || !row.customer_va || row.expires_at === null) return null;
    return {
      bankName: this.app.config.bank.name,
      bankBaseUrl: this.app.config.bank.publicBaseUrl,
      virtualAccountNumber: row.customer_va,
      reference: row.reference,
      amountCents: toInt(row.requested_amount_cents ?? row.amount_cents),
      expiresAt: toIso(row.expires_at),
    };
  }

  async view(id: string, q: Queryable = this.app.db): Promise<MintView> {
    const row = await this.row(id, q);
    const mint = this.toMintRequest(row, (await this.approvals([id], q)).get(id) ?? []);
    return { ...mint, depositInstructions: this.depositInstructions(row) };
  }

  private async rowsToViews(rows: MintRow[], q: Queryable): Promise<MintView[]> {
    const approvals = await this.approvals(
      rows.map((r) => r.id),
      q,
    );
    return rows.map((r) => ({ ...this.toMintRequest(r, approvals.get(r.id) ?? []), depositInstructions: this.depositInstructions(r) }));
  }

  /** Newest first. */
  async list(): Promise<MintRequest[]> {
    const { rows } = await this.app.db.query<MintRow>(`${SELECT} ORDER BY m.seq DESC`);
    const approvals = await this.approvals(
      rows.map((r) => r.id),
      this.app.db,
    );
    return rows.map((r) => this.toMintRequest(r, approvals.get(r.id) ?? []));
  }

  /** One partner's mints, newest first. */
  async listForPartner(customerId: string, options: { limit: number; status?: MintStatus }): Promise<MintView[]> {
    const params: unknown[] = [customerId, options.limit];
    let filter = "";
    if (options.status) {
      params.push(options.status);
      filter = " AND m.status = $3";
    }
    const { rows } = await this.app.db.query<MintRow>(
      `${SELECT} WHERE m.customer_id = $1${filter} ORDER BY m.seq DESC LIMIT $2`,
      params,
    );
    return this.rowsToViews(rows, this.app.db);
  }

  /** A partner's own mint, or 404 (also when it belongs to somebody else). */
  async viewForPartner(customerId: string, id: string): Promise<MintView> {
    const { rows } = await this.app.db.query<MintRow>(`${SELECT} WHERE m.id = $1 AND m.customer_id = $2`, [id, customerId]);
    if (!rows[0]) throw new HttpError(404, "not_found", `Mint ${id} does not exist.`);
    return (await this.rowsToViews(rows, this.app.db))[0];
  }

  /** Awaiting a person, newest first. */
  async awaitingApproval(): Promise<MintRequest[]> {
    const { rows } = await this.app.db.query<MintRow>(
      `${SELECT} WHERE m.status = 'awaiting_approval' AND m.pending_refund IS NULL ORDER BY m.seq DESC`,
    );
    const approvals = await this.approvals(
      rows.map((r) => r.id),
      this.app.db,
    );
    return rows.map((r) => this.toMintRequest(r, approvals.get(r.id) ?? []));
  }

  /* ───────────── Sandbox limits ───────────── */

  /** Mints plus redemptions started in the rolling last 24 hours. */
  async flowsToday(customerId: string, q: Queryable = this.app.db): Promise<number> {
    const { rows } = await q.query<{ n: unknown }>(
      `SELECT (SELECT COUNT(*) FROM mint_requests WHERE customer_id = $1 AND created_at > now() - interval '24 hours')
            + (SELECT COUNT(*) FROM redemptions WHERE customer_id = $1 AND created_at > now() - interval '24 hours') AS n`,
      [customerId],
    );
    return toInt(rows[0].n);
  }

  /**
   * What the partner holds or is about to hold: the on-chain balance of every wallet it registered,
   * money received but not yet minted, and (with `includeIntents`) unpaid intents.
   */
  async exposureCents(customer: CustomerRecord, options: { excludeId?: string; includeIntents: boolean }): Promise<number> {
    const balances = await Promise.all(customer.wallets.map((w) => this.app.chain.balanceOf(w.address)));
    const held = balances.reduce((sum, units) => sum + unitsToCents(units), 0);
    const statuses = options.includeIntents ? [...IN_FLIGHT, "awaiting_funds"] : IN_FLIGHT;
    const { rows } = await this.app.db.query<{ total: unknown }>(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM mint_requests
        WHERE customer_id = $1 AND status = ANY($2::text[]) AND pending_refund IS NULL AND id <> $3
          AND (status <> 'awaiting_funds' OR expires_at > now())`,
      [customer.id, statuses, options.excludeId ?? ""],
    );
    return held + toInt(rows[0].total);
  }

  private limitsSentence(limits: SandboxLimits): string {
    return `the sandbox cap of ${formatSgd(limits.maxOutstandingCents)} outstanding and ${limits.maxFlowsPerDay} mints or redemptions a day`;
  }

  /* ───────────── Step 0: the intent (partner API) ───────────── */

  private newReference(): string {
    const bytes = crypto.randomBytes(REFERENCE_LENGTH);
    let out = "";
    for (const b of bytes) out += REFERENCE_ALPHABET[b % REFERENCE_ALPHABET.length];
    return `${this.app.config.token.symbol}-${out}`;
  }

  extractReference(text: string): string | null {
    const match = this.referencePattern.exec(text);
    return match ? match[0].toUpperCase() : null;
  }

  async createIntent(customerId: string, body: CreateMintBody): Promise<MintView> {
    const { app } = this;
    const { policy } = app.config;
    const customer = await this.customers.get(customerId);
    if (customer.status !== "active" || !customer.virtualAccountNumber) {
      throw new HttpError(403, "forbidden", `Partner ${customerId} is ${customer.status} and cannot mint.`);
    }
    const walletAddress = parseWalletAddress(body.walletAddress);
    const wallet = await this.customers.wallet(customerId, walletAddress);
    if (!wallet) {
      throw new HttpError(422, "wallet_not_registered", `Wallet ${walletAddress} is not registered to this partner. Register it with POST /v1/wallets first.`);
    }
    if (wallet.status !== "active") {
      throw new HttpError(409, "wallet_not_active", `Wallet ${walletAddress} is ${wallet.status}; only active wallets can receive a mint.`);
    }
    if (!app.sanctions.loaded) throw new SanctionsUnavailableError();
    if (body.amountCents < policy.minMintCents || body.amountCents > policy.maxMintCents) {
      throw new HttpError(
        422,
        "limit_exceeded",
        `${formatSgd(body.amountCents)} is outside the mint limits of ${formatSgd(policy.minMintCents)} to ${formatSgd(policy.maxMintCents)}.`,
      );
    }
    const { limits } = customer;
    if ((await this.flowsToday(customerId)) + 1 > limits.maxFlowsPerDay) {
      throw new HttpError(422, "limit_exceeded", `This partner has reached ${limits.maxFlowsPerDay} mints and redemptions in the last 24 hours (${this.limitsSentence(limits)}).`);
    }
    const exposure = await this.exposureCents(customer, { includeIntents: true });
    if (exposure + body.amountCents > limits.maxOutstandingCents) {
      throw new HttpError(
        422,
        "limit_exceeded",
        `Minting ${formatSgd(body.amountCents)} would take this partner to ${formatSgd(exposure + body.amountCents)} (held, in flight and open intents), above ${this.limitsSentence(limits)}.`,
      );
    }

    const id = newId("mint");
    for (let attempt = 0; ; attempt++) {
      const reference = this.newReference();
      try {
        return await app.bus.transaction(async (uow) => {
          await uow.q.query(
            `INSERT INTO mint_requests
               (id, customer_id, amount_cents, requested_amount_cents, status, wallet_address, reference, expires_at, created_via)
             VALUES ($1, $2, $3, $3, 'awaiting_funds', $4, $5, clock_timestamp() + ($6::integer * interval '1 second'), 'api')`,
            [id, customerId, body.amountCents, walletAddress, reference, policy.mintIntentTtlSeconds],
          );
          await uow.emit("mint.created", id, { mintRequest: await this.get(id, uow.q) });
          return this.view(id, uow.q);
        });
      } catch (error) {
        // A reference collision (50 random bits) is retried with a new one.
        if ((error as { code?: string }).code !== "23505" || attempt >= 3) throw error;
      }
    }
  }

  /* ───────────── Step 1: money arrives ───────────── */

  /**
   * Called for a webhook whose signature and timestamp have already been verified.
   * Idempotent on the bank's event id and on the bank transaction id.
   */
  async handleDeposit(event: BankWebhookEvent): Promise<{ duplicate: boolean; mintRequestId: string | null }> {
    const { app } = this;

    const seen = await app.db.query<{ event_id: string }>(
      "SELECT event_id FROM bank_webhook_events WHERE event_id = $1 OR bank_txn_id = $2",
      [event.id, event.data.txn.id],
    );
    if (seen.rows.length > 0) return { duplicate: true, mintRequestId: null };

    // Confirm at source: the transaction as the bank's own API reports it is what gets booked.
    const txn = await app.bank.getTxn(event.data.txn.id);
    if (txn.toAccountId !== app.trustAccountId) {
      throw new HttpError(400, "not_our_account", `Bank transaction ${txn.id} did not credit the trust account.`);
    }
    const trustBalanceCents = (await app.bank.getAccount(app.trustAccountId)).account.balanceCents;
    const reference = this.extractReference(txn.reference);

    const newMintId = newId("mint");
    type Outcome = { kind: "duplicate" } | { kind: "unmatched"; flowId: string | null } | { kind: "matched"; id: string };
    const outcome = await app.bus.transaction(async (uow): Promise<Outcome> => {
      const inserted = await uow.q.query(
        "INSERT INTO bank_webhook_events (event_id, bank_txn_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id",
        [event.id, txn.id],
      );
      const already = await uow.q.query(
        "SELECT 1 FROM mint_requests WHERE bank_txn_id = $1 UNION ALL SELECT 1 FROM unmatched_deposits WHERE bank_txn_id = $1",
        [txn.id],
      );
      if (inserted.rows.length === 0 || already.rows.length > 0) return { kind: "duplicate" };

      const unmatched = async (reason: string, flowId: string | null, customerId: string | null): Promise<Outcome> => {
        await uow.q.query(
          `INSERT INTO unmatched_deposits (bank_txn_id, amount_cents, from_bank_account_id, virtual_account_number, reason, status, flow_id, customer_id)
           VALUES ($1, $2, $3, $4, $5, 'received', $6, $7)`,
          [txn.id, txn.amountCents, txn.fromAccountId, txn.virtualAccountNumber, reason, flowId, customerId],
        );
        await app.ledger.post(uow, {
          flowId,
          description: `Deposit of ${formatSgd(txn.amountCents)} received (bank txn ${txn.id}) and held for return: ${reason}`,
          idempotencyKey: `deposit:${txn.id}`,
          lines: transfer(ACCOUNT.RESERVE_CASH, ACCOUNT.UNALLOCATED, txn.amountCents),
        });
        return { kind: "unmatched", flowId };
      };

      const customer = txn.virtualAccountNumber
        ? await this.customers.findActiveByVirtualAccount(txn.virtualAccountNumber, uow.q)
        : null;
      if (!customer) {
        return unmatched(
          txn.virtualAccountNumber
            ? `virtual account ${txn.virtualAccountNumber} does not belong to an active customer`
            : "the transfer did not use a virtual account number",
          null,
          null,
        );
      }

      const booked = async (id: string): Promise<Outcome> => {
        await uow.emit("bank.deposit.received", id, {
          mintRequestId: id,
          customerId: customer.id,
          amountCents: txn.amountCents,
          bankTxnId: txn.id,
          virtualAccountNumber: txn.virtualAccountNumber as string,
          trustBalanceCents,
        });
        await app.ledger.post(uow, {
          flowId: id,
          description: `Deposit of ${formatSgd(txn.amountCents)} received from ${customer.legalName} (bank txn ${txn.id})`,
          idempotencyKey: `deposit:${txn.id}`,
          lines: transfer(ACCOUNT.RESERVE_CASH, ACCOUNT.MINT_PENDING, txn.amountCents),
        });
        return { kind: "matched", id };
      };

      if (reference) {
        const { rows } = await uow.q.query<MintRow>(`${SELECT} WHERE m.reference = $1 FOR UPDATE OF m`, [reference]);
        const intent = rows[0];
        if (!intent || intent.customer_id !== customer.id) {
          // Never reveal or touch another partner's intent.
          return unmatched(`reference ${reference} does not match a mint request of ${customer.legalName}`, null, customer.id);
        }
        const live = await uow.q.query<{ live: boolean }>("SELECT $1::timestamptz > clock_timestamp() AS live", [intent.expires_at]);
        if (intent.status === "awaiting_funds" && live.rows[0].live) {
          await uow.q.query(
            `UPDATE mint_requests
                SET status = 'funds_received', amount_cents = $2, bank_txn_id = $3, funds_received_at = clock_timestamp(),
                    funds_txn_at = $4, funds_from_account_id = $5
              WHERE id = $1`,
            [intent.id, txn.amountCents, txn.id, txn.at, txn.fromAccountId],
          );
          return booked(intent.id);
        }
        if (intent.status === "awaiting_funds") await this.expireLocked(uow, intent.id);
        const why =
          intent.status === "awaiting_funds" || intent.status === "expired"
            ? `mint request ${intent.id} expired at ${toIso(intent.expires_at)} before the money arrived`
            : `mint request ${intent.id} has already been paid`;
        return unmatched(`reference ${reference}: ${why}`, intent.id, customer.id);
      }

      // No reference: the standing deposit account mints to the customer's first active wallet.
      const wallet = await this.customers.firstActiveWallet(customer.id, uow.q);
      if (!wallet) return unmatched(`${customer.legalName} has no active wallet to mint to`, null, customer.id);
      await uow.q.query(
        `INSERT INTO mint_requests
           (id, customer_id, amount_cents, status, bank_txn_id, wallet_address, funds_received_at, funds_txn_at, funds_from_account_id, created_via)
         VALUES ($1, $2, $3, 'funds_received', $4, $5, clock_timestamp(), $6, $7, 'deposit')`,
        [newMintId, customer.id, txn.amountCents, txn.id, wallet.address, txn.at, txn.fromAccountId],
      );
      return booked(newMintId);
    });

    if (outcome.kind === "duplicate") return { duplicate: true, mintRequestId: null };
    if (outcome.kind === "unmatched") {
      app.warn(`deposit ${txn.id} could not be matched to an open mint; returning it to ${txn.fromAccountId}`);
      this.kickReturn(txn.id);
      return { duplicate: false, mintRequestId: null };
    }
    app.log(`deposit ${txn.id} of ${formatSgd(txn.amountCents)} -> mint request ${outcome.id}`);
    this.kick(outcome.id);
    return { duplicate: false, mintRequestId: outcome.id };
  }

  /* ───────────── The state machine ───────────── */

  kick(id: string, fromSweep = false): void {
    this.runner.kick(`mint:${id}`, () => this.advance(id), fromSweep);
  }

  /** Moves a request forward until it needs a person, finishes, or hits an error worth retrying. */
  private async advance(id: string): Promise<void> {
    for (;;) {
      const row = await this.row(id);
      try {
        if (row.pending_refund !== null) {
          await this.refund(row);
          return;
        }
        switch (row.status) {
          case "funds_received":
            await this.runChecks(row);
            break;
          case "approved":
            await this.finalChecks(row);
            break;
          case "attesting":
            await this.attest(row);
            break;
          case "minting":
            await this.mint(row);
            break;
          default:
            return; // awaiting_funds and awaiting_approval wait for people; the rest are final
        }
      } catch (error) {
        // The contract said no: that is final for this request. Anything else is retried by the runner.
        if (!(error instanceof ContractRevertError)) throw error;
        if (!(await this.fail(row.id, error.message))) throw error;
      }
    }
  }

  /* ───────────── Step 2: automatic checks, then policy or officers ───────────── */

  private policyLabel(): string {
    return `Policy: auto-approve up to ${formatSgd(this.app.config.policy.autoApproveMaxCents)}`;
  }

  private async runChecks(row: MintRow): Promise<void> {
    const { app } = this;
    const { policy } = app.config;
    const amountCents = toInt(row.amount_cents);
    const customer = await this.customers.get(row.customer_id);
    const wallet = await this.customers.wallet(customer.id, row.wallet_address);

    const checks: CheckResult[] = [];
    const walletActive = wallet?.status === "active";
    checks.push({
      name: "Customer is active",
      ok: customer.status === "active" && walletActive,
      detail: `${customer.legalName} is ${customer.status}; destination wallet ${row.wallet_address} is ${wallet?.status ?? "not registered"}.`,
    });

    if (!app.sanctions.loaded) {
      checks.push({
        name: "Wallet not sanctioned",
        ok: false,
        detail: "The OFAC SDN list is not loaded, so the wallet cannot be screened. Failing closed.",
      });
    } else {
      const info = app.sanctions.info();
      const screened = app.sanctions.screenWallet(row.wallet_address);
      checks.push({
        name: "Wallet not sanctioned",
        ok: !screened.hit,
        detail: screened.hit
          ? `${row.wallet_address} is listed by OFAC under "${screened.listedName}".`
          : `${row.wallet_address} is not among the ${info.cryptoAddressCount} addresses on the OFAC SDN list fetched ${info.fetchedAt}.`,
      });
    }

    // Mint limits, and the partner's sandbox caps, checked again now that the real amount is known.
    const { limits } = customer;
    const withinRange = amountCents >= policy.minMintCents && amountCents <= policy.maxMintCents;
    const exposure = await this.exposureCents(customer, { excludeId: row.id, includeIntents: false });
    const withinCap = exposure + amountCents <= limits.maxOutstandingCents;
    // An intent was counted against the daily number when it was created; a plain deposit is counted now.
    const flows = await this.flowsToday(customer.id);
    const withinFlows = row.created_via === "api" || flows <= limits.maxFlowsPerDay;
    const limitProblems: string[] = [];
    if (!withinRange) limitProblems.push(`${formatSgd(amountCents)} is outside the limits of ${formatSgd(policy.minMintCents)} to ${formatSgd(policy.maxMintCents)}`);
    if (!withinCap) limitProblems.push(`the partner would hold ${formatSgd(exposure + amountCents)}, above its sandbox cap of ${formatSgd(limits.maxOutstandingCents)}`);
    if (!withinFlows) limitProblems.push(`the partner has started ${flows} mints and redemptions in 24 hours, above its sandbox cap of ${limits.maxFlowsPerDay}`);
    checks.push({
      name: "Within mint limits",
      ok: limitProblems.length === 0,
      detail:
        limitProblems.length === 0
          ? `${formatSgd(amountCents)} is within the limits of ${formatSgd(policy.minMintCents)} to ${formatSgd(policy.maxMintCents)}, and within the partner's sandbox cap (${formatSgd(exposure + amountCents)} of ${formatSgd(limits.maxOutstandingCents)}).`
          : `${limitProblems.join("; ")}.`,
    });

    const allowanceCents = unitsToCents(await app.chain.minterAllowance());
    checks.push({
      name: "Minter allowance sufficient",
      ok: allowanceCents >= amountCents,
      detail: `The minter's remaining on-chain allowance is ${formatSgd(allowanceCents)}.`,
    });

    const passed = checks.every((c) => c.ok);
    const byPolicy = passed && policy.autoApproveMaxCents > 0 && amountCents <= policy.autoApproveMaxCents;
    const requiredApprovals = byPolicy ? 1 : amountCents > policy.dualApprovalThresholdCents ? 2 : 1;

    const approvedByPolicy = await app.bus.transaction(async (uow) => {
      if (!passed) {
        const failed = checks.filter((c) => !c.ok).map((c) => c.name);
        const pending: PendingRefund = {
          kind: "rejected",
          by: "system",
          reason: `Automatic checks failed: ${failed.join(", ")}.`,
          at: new Date().toISOString(),
        };
        await uow.q.query(
          "UPDATE mint_requests SET checks = $2::jsonb, required_approvals = $3, pending_refund = $4::jsonb WHERE id = $1 AND status = 'funds_received'",
          [row.id, JSON.stringify(checks), requiredApprovals, JSON.stringify(pending)],
        );
        await uow.emit("mint.checks.completed", row.id, { mintRequestId: row.id, checks, passed });
        return false;
      }
      if (byPolicy) {
        // A written rule, not a person: recorded as approver "policy" with the rule as its label.
        await uow.q.query(
          `UPDATE mint_requests SET checks = $2::jsonb, required_approvals = 1, approval_mode = 'policy', status = 'approved'
            WHERE id = $1 AND status = 'funds_received'`,
          [row.id, JSON.stringify(checks)],
        );
        await uow.emit("mint.checks.completed", row.id, { mintRequestId: row.id, checks, passed });
        await uow.q.query(
          "INSERT INTO mint_approvals (mint_request_id, approver_id, actor_id, approver_label) VALUES ($1, 'policy', 'policy', $2)",
          [row.id, this.policyLabel()],
        );
        await uow.emit("mint.approval.recorded", row.id, { mintRequestId: row.id, approverId: "policy", approvals: 1, required: 1 });
        return true;
      }
      await uow.q.query(
        `UPDATE mint_requests SET checks = $2::jsonb, required_approvals = $3, approval_mode = 'officers', status = 'awaiting_approval'
          WHERE id = $1 AND status = 'funds_received'`,
        [row.id, JSON.stringify(checks), requiredApprovals],
      );
      await uow.emit("mint.checks.completed", row.id, { mintRequestId: row.id, checks, passed });
      await uow.emit("mint.awaiting_approval", row.id, { mintRequest: await this.get(row.id, uow.q) });
      return false;
    });
    if (approvedByPolicy) app.log(`mint request ${row.id}: ${formatSgd(amountCents)} approved by policy`);
  }

  /* ───────────── Step 3: approvals by people ───────────── */

  private approverLabel(approverId: string, displayName: string | null): string {
    const label = this.app.config.policy.approvers.find((a) => a.id === approverId)?.label ?? approverId;
    return displayName ? `${label} (${displayName})` : label;
  }

  async approve(id: string, identity: ApproverIdentity): Promise<MintRequest> {
    const mintRequest = await this.app.bus.transaction(async (uow) => {
      const row = await this.row(id, uow.q, true);
      if (row.status !== "awaiting_approval" || row.pending_refund !== null) {
        throw new HttpError(409, "invalid_state", `Mint request ${id} is ${row.status}, not awaiting approval.`);
      }
      const existing = await this.approvalActors(id, uow.q);
      if (existing.some((a) => a.actorId === identity.actorId)) {
        throw new HttpError(409, "approver_already_approved", "You have already approved this mint request; a second approval must come from a different person.");
      }
      // A person holding both officer roles counts once, under the role not yet represented.
      const used = new Set(existing.map((a) => a.approverId));
      const approverId = identity.approverIds.find((r) => !used.has(r)) ?? identity.approverIds[0];
      // The primary key (mint_request_id, actor_id) is what makes a second approval by the same person impossible.
      const inserted = await uow.q.query(
        `INSERT INTO mint_approvals (mint_request_id, approver_id, actor_id, approver_label) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING RETURNING actor_id`,
        [id, approverId, identity.actorId, this.approverLabel(approverId, identity.displayName)],
      );
      if (inserted.rows.length === 0) {
        throw new HttpError(409, "approver_already_approved", "You have already approved this mint request.");
      }
      const count = existing.length + 1;
      await uow.emit("mint.approval.recorded", id, { mintRequestId: id, approverId, approvals: count, required: row.required_approvals });
      if (count >= row.required_approvals) {
        await uow.q.query("UPDATE mint_requests SET status = 'approved' WHERE id = $1", [id]);
      }
      return this.get(id, uow.q);
    });

    if (mintRequest.status === "approved") this.kick(id);
    return mintRequest;
  }

  /** Rejects a request that is awaiting approval and refunds the deposit through the bank API. */
  async reject(id: string, identity: ApproverIdentity, reason: string): Promise<MintRequest> {
    const label = this.approverLabel(identity.approverIds[0], identity.displayName);
    return this.runner.exclusive(
      `mint:${id}`,
      async () => {
        await this.app.bus.transaction(async (uow) => {
          const row = await this.row(id, uow.q, true);
          if (row.status !== "awaiting_approval" || row.pending_refund !== null) {
            throw new HttpError(409, "invalid_state", `Mint request ${id} is ${row.status}, not awaiting approval.`);
          }
          const pending: PendingRefund = {
            kind: "rejected",
            by: identity.actorId,
            reason: `Rejected by ${label}: ${reason}`,
            at: new Date().toISOString(),
          };
          await uow.q.query("UPDATE mint_requests SET pending_refund = $2::jsonb WHERE id = $1", [id, JSON.stringify(pending)]);
        });
        // The decision is durable from here on: a passing hiccup is retried here a couple of times,
        // and if the refund still cannot be made, the sweep finishes it.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await this.refund(await this.row(id));
            break;
          } catch (error) {
            if (attempt === 3) {
              this.app.warn(`mint request ${id}: refund after rejection will be retried by the sweep (${errorMessage(error)})`);
              break;
            }
            await sleep(1_000 * attempt);
          }
        }
        return this.get(id);
      },
      () => new HttpError(409, "mint_request_busy", `Mint request ${id} is being processed right now. Try again.`),
    );
  }

  /* ───────────── Step 4: last look, then the reserve attestation ───────────── */

  private async finalChecks(row: MintRow): Promise<void> {
    const customer = await this.customers.get(row.customer_id);
    const wallet = await this.customers.wallet(customer.id, row.wallet_address);
    let refusal: string | null = null;
    if (customer.status !== "active") {
      refusal = `Customer is ${customer.status}.`;
    } else if (wallet?.status !== "active") {
      refusal = `Destination wallet ${row.wallet_address} is ${wallet?.status ?? "not registered"}.`;
    } else if (!this.app.sanctions.loaded) {
      refusal = "The OFAC SDN list is not loaded, so the wallet cannot be re-screened. Minting refused (fail closed).";
    } else {
      const screened = this.app.sanctions.screenWallet(row.wallet_address);
      if (screened.hit) refusal = `Wallet ${row.wallet_address} is listed by OFAC under "${screened.listedName}".`;
    }
    if (refusal) {
      await this.fail(row.id, refusal);
      return;
    }
    await this.app.db.query("UPDATE mint_requests SET status = 'attesting' WHERE id = $1 AND status = 'approved'", [row.id]);
  }

  /** The attestor key posts the trust balance, read from the bank API a moment earlier, on-chain. */
  private async attest(row: MintRow): Promise<void> {
    const { app } = this;
    let receipt = await app.chain.resumeTransaction(row.attestation_tx_hash, "attestReserves", row.id);
    let bankBalanceCents: number;
    if (receipt) {
      bankBalanceCents = await this.attestor.figureAt(receipt);
    } else {
      ({ receipt, bankBalanceCents } = await this.attestor.post(async (hash) => {
        await app.db.query("UPDATE mint_requests SET attestation_tx_hash = $2 WHERE id = $1", [row.id, hash]);
      }, row.id));
    }
    const mined = receipt;
    await app.bus.transaction(async (uow) => {
      await uow.q.query(
        "UPDATE mint_requests SET status = 'minting', attestation_tx_hash = $2 WHERE id = $1 AND status = 'attesting'",
        [row.id, mined.transactionHash],
      );
      await uow.emit("attestation.confirmed", row.id, {
        mintRequestId: row.id,
        attestedReservesCents: bankBalanceCents,
        bankBalanceCents,
        txHash: mined.transactionHash,
        blockNumber: Number(mined.blockNumber),
      });
    });
  }

  /* ───────────── Step 5: the mint itself ───────────── */

  private async mint(row: MintRow): Promise<void> {
    const { app } = this;
    const amountCents = toInt(row.amount_cents);
    const customer = await this.customers.get(row.customer_id);
    const to = row.wallet_address;

    // Sending the transaction and booking it are one step as far as reconciliation is concerned.
    await app.books.run(async () => {
      let receipt: TransactionReceipt | null = await app.chain.resumeTransaction(row.mint_tx_hash, "mint", row.id);
      if (!receipt) {
        receipt = await app.chain.send("minter", "mint", [to, centsToUnits(amountCents)], {
          flowId: row.id,
          onSigned: async (hash) => {
            await app.db.query("UPDATE mint_requests SET mint_tx_hash = $2 WHERE id = $1", [row.id, hash]);
          },
          onBroadcast: async (hash) => {
            await app.bus.emit("mint.tx.submitted", row.id, {
              mintRequestId: row.id,
              txHash: hash,
              minter: app.chain.roles.minter,
              to,
              amountCents,
            });
          },
        });
      }
      if (row.mint_block_number !== null) return; // already booked before a restart

      const mined = receipt;
      const [supply, allowance] = await Promise.all([
        app.chain.totalSupply(mined.blockNumber),
        app.chain.minterAllowance(mined.blockNumber),
      ]);
      await app.bus.transaction(async (uow) => {
        await uow.q.query("UPDATE mint_requests SET mint_tx_hash = $2, mint_block_number = $3 WHERE id = $1", [
          row.id,
          mined.transactionHash,
          Number(mined.blockNumber),
        ]);
        await uow.emit("mint.tx.confirmed", row.id, {
          mintRequestId: row.id,
          txHash: mined.transactionHash,
          blockNumber: Number(mined.blockNumber),
          gasUsed: mined.gasUsed.toString(),
          totalSupplyCents: unitsToCents(supply),
          minterAllowanceCents: unitsToCents(allowance),
        });
        await app.ledger.post(uow, {
          flowId: row.id,
          description: `Minted ${formatSgd(amountCents)} of ${app.config.token.symbol} to ${customer.legalName} (tx ${mined.transactionHash})`,
          idempotencyKey: `mint:${row.id}`,
          lines: transfer(ACCOUNT.MINT_PENDING, ACCOUNT.TOKENS_OUTSTANDING, amountCents),
        });
      });
    });

    await this.recon.run(row.id);

    await app.bus.transaction(async (uow) => {
      const done = await uow.q.query(
        "UPDATE mint_requests SET status = 'completed', completed_at = clock_timestamp() WHERE id = $1 AND status = 'minting' RETURNING id",
        [row.id],
      );
      if (done.rows.length > 0) await uow.emit("mint.completed", row.id, { mintRequest: await this.get(row.id, uow.q) });
    });
    app.log(`mint request ${row.id} completed: ${formatSgd(amountCents)} to ${to}`);
  }

  /* ───────────── Failure and refunds ───────────── */

  /** After approval, something refused the mint for good. The deposit goes back to the customer. */
  private async fail(id: string, reason: string): Promise<boolean> {
    const failed = await this.app.bus.transaction(async (uow) => {
      const pending: PendingRefund = { kind: "failed", by: "system", reason, at: new Date().toISOString() };
      const updated = await uow.q.query(
        `UPDATE mint_requests SET status = 'failed', failure_reason = $2, pending_refund = $3::jsonb
          WHERE id = $1 AND status IN ('approved', 'attesting', 'minting') RETURNING id`,
        [id, reason, JSON.stringify(pending)],
      );
      if (updated.rows.length > 0) await uow.emit("mint.failed", id, { mintRequestId: id, reason });
      return updated.rows.length > 0;
    });
    if (failed) this.app.warn(`mint request ${id} failed: ${reason}`);
    return failed;
  }

  /**
   * Sends the deposit back to the account it came from through the bank API and reverses the
   * ledger. Idempotent: the payout carries an idempotency key and the ledger entry is keyed too.
   */
  private async refund(row: MintRow): Promise<void> {
    const { app } = this;
    const pending = json<PendingRefund>(row.pending_refund);
    const amountCents = toInt(row.amount_cents);
    const customer = await this.customers.get(row.customer_id);
    const toAccountId = row.funds_from_account_id ?? customer.bankAccountId;

    await app.books.run(async () => {
      const txn = await app.bank.payout(
        {
          fromAccountId: app.trustAccountId,
          toAccountId,
          amountCents,
          reference: `Refund of deposit ${row.bank_txn_id} (mint request ${row.id})`,
        },
        `refund:${row.id}`,
      );
      await app.bus.transaction(async (uow) => {
        await app.ledger.post(uow, {
          flowId: row.id,
          description: `Deposit of ${formatSgd(amountCents)} refunded to ${customer.legalName} after ${
            pending.kind === "rejected" ? "the mint request was rejected" : "the mint failed"
          } (bank txn ${txn.id})`,
          idempotencyKey: `refund:${row.id}`,
          lines: transfer(ACCOUNT.MINT_PENDING, ACCOUNT.RESERVE_CASH, amountCents),
        });
        if (pending.kind === "rejected") {
          await uow.q.query(
            `UPDATE mint_requests
                SET status = 'rejected', failure_reason = $2, refund_bank_txn_id = $3, pending_refund = NULL,
                    completed_at = clock_timestamp()
              WHERE id = $1`,
            [row.id, pending.reason, txn.id],
          );
          await uow.emit("mint.rejected", row.id, { mintRequest: await this.get(row.id, uow.q), refundBankTxnId: txn.id });
        } else {
          await uow.q.query(
            "UPDATE mint_requests SET refund_bank_txn_id = $2, pending_refund = NULL, completed_at = clock_timestamp() WHERE id = $1",
            [row.id, txn.id],
          );
        }
      });
    });
    await this.lowerAttestation(row.id);
    await this.recon.run(row.id);
    app.log(`mint request ${row.id}: deposit of ${formatSgd(amountCents)} refunded (${pending.reason})`);
  }

  /** Internal: the refund payout of a rejected or failed request, for the flow tracker. */
  async refundTxnId(id: string): Promise<string | null> {
    const { rows } = await this.app.db.query<{ refund_bank_txn_id: string | null }>(
      "SELECT refund_bank_txn_id FROM mint_requests WHERE id = $1",
      [id],
    );
    return rows[0]?.refund_bank_txn_id ?? null;
  }

  /* ───────────── Deposits nobody can be matched to ───────────── */

  private kickReturn(bankTxnId: string, fromSweep = false): void {
    this.runner.kick(`return:${bankTxnId}`, () => this.returnUnmatched(bankTxnId), fromSweep);
  }

  private async returnUnmatched(bankTxnId: string): Promise<void> {
    const { app } = this;
    const { rows } = await app.db.query<{ amount_cents: unknown; from_bank_account_id: string; status: string; flow_id: string | null }>(
      "SELECT amount_cents, from_bank_account_id, status, flow_id FROM unmatched_deposits WHERE bank_txn_id = $1",
      [bankTxnId],
    );
    if (!rows[0] || rows[0].status !== "received") return;
    const amountCents = toInt(rows[0].amount_cents);
    const flowId = rows[0].flow_id;

    await app.books.run(async () => {
      const txn = await app.bank.payout(
        {
          fromAccountId: app.trustAccountId,
          toAccountId: rows[0].from_bank_account_id,
          amountCents,
          reference: `Return of deposit ${bankTxnId}`,
        },
        `return:${bankTxnId}`,
      );
      await app.bus.transaction(async (uow) => {
        await uow.q.query(
          "UPDATE unmatched_deposits SET status = 'returned', return_bank_txn_id = $2 WHERE bank_txn_id = $1",
          [bankTxnId, txn.id],
        );
        await app.ledger.post(uow, {
          flowId,
          description: `Deposit of ${formatSgd(amountCents)} returned to its sender (bank txn ${txn.id})`,
          idempotencyKey: `return:${bankTxnId}`,
          lines: transfer(ACCOUNT.UNALLOCATED, ACCOUNT.RESERVE_CASH, amountCents),
        });
      });
    });
    await this.lowerAttestation(flowId);
    await this.recon.run(flowId);
  }

  /** Internal: deposits sent back that quoted this flow's reference, for the flow tracker. */
  async returnedDeposits(flowId: string): Promise<{ bankTxnId: string; amountCents: number; reason: string; returnBankTxnId: string | null }[]> {
    const { rows } = await this.app.db.query<{ bank_txn_id: string; amount_cents: unknown; reason: string; return_bank_txn_id: string | null }>(
      "SELECT bank_txn_id, amount_cents, reason, return_bank_txn_id FROM unmatched_deposits WHERE flow_id = $1 ORDER BY created_at",
      [flowId],
    );
    return rows.map((r) => ({ bankTxnId: r.bank_txn_id, amountCents: toInt(r.amount_cents), reason: r.reason, returnBankTxnId: r.return_bank_txn_id }));
  }

  /**
   * Cash has just left the trust account. If an earlier attestation counted it, the on-chain
   * figure is brought down now. Should that fail, the attestor's watchdog does it shortly after.
   */
  private async lowerAttestation(flowId: string | null): Promise<void> {
    try {
      await this.attestor.lowerIfOverstated(flowId);
    } catch (error) {
      this.app.warn(`could not lower the attested reserves right away: ${errorMessage(error)}`);
    }
  }

  /* ───────────── Expiry and resume ───────────── */

  private async expireLocked(uow: UnitOfWork, id: string): Promise<boolean> {
    const updated = await uow.q.query(
      "UPDATE mint_requests SET status = 'expired', expired_at = clock_timestamp() WHERE id = $1 AND status = 'awaiting_funds' RETURNING id",
      [id],
    );
    if (updated.rows.length === 0) return false;
    await uow.emit("mint.expired", id, { mintRequest: await this.get(id, uow.q) });
    return true;
  }

  /** Unpaid intents past their expiry become `expired`. */
  async expireStale(): Promise<void> {
    const { rows } = await this.app.db.query<{ id: string }>(
      "SELECT id FROM mint_requests WHERE status = 'awaiting_funds' AND expires_at <= clock_timestamp()",
    );
    for (const { id } of rows) {
      const expired = await this.app.bus.transaction(async (uow) => {
        await uow.q.query("SELECT id FROM mint_requests WHERE id = $1 FOR UPDATE", [id]);
        return this.expireLocked(uow, id);
      });
      if (expired) this.app.log(`mint request ${id} expired without payment`);
    }
  }

  /** Kicks every request that is neither final nor waiting for a person. Also runs right after startup. */
  async sweep(): Promise<void> {
    await this.expireStale();
    const stuck = await this.app.db.query<{ id: string }>(
      `SELECT id FROM mint_requests
        WHERE status IN ('funds_received', 'approved', 'attesting', 'minting') OR pending_refund IS NOT NULL`,
    );
    for (const row of stuck.rows) this.kick(row.id, true);

    const unmatched = await this.app.db.query<{ bank_txn_id: string }>(
      "SELECT bank_txn_id FROM unmatched_deposits WHERE status = 'received'",
    );
    for (const row of unmatched.rows) this.kickReturn(row.bank_txn_id, true);
  }
}
