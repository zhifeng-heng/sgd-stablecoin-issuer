/**
 * The redemption flow.
 *
 *   partner signs an EIP-2612 permit (spender = the minter address); the permit is validated
 *   -> minter submits `permit`, then `transferFrom(wallet -> minter)` straight away   (tokens_received)
 *      (so a permit cannot expire while an officer is away; the coins are held by the minter address)
 *   -> above the redemption threshold: one approval from the treasury officer        (awaiting_approval -> approved)
 *   -> minter burns the coins                                                      (burned)
 *   -> bank payout from the trust account to the partner's bank account            (paid_out)
 *   -> fresh reserve attestation, reconciliation                                   (completed)
 *
 * Rejected by the officer: the minter sends the held coins back to the wallet      (rejected)
 *
 * If the contract refuses to hand the coins over (a frozen wallet, a bad permit), the redemption
 * fails with the contract's own revert reason and nothing has moved. Once the coins have been
 * collected there is no failing any more: every later step is retried until it goes through.
 *
 * Ledger: collecting moves the coins from "Tokens outstanding" to "Tokens held for redemption";
 * the burn moves them to "Redemption payable"; a return moves them back to "Tokens outstanding".
 */
import { recoverTypedDataAddress } from "viem";
import type { TransactionReceipt } from "viem";
import type { CreateRedemptionV1Body } from "../../../shared/api-v1.ts";
import type {
  ApprovalRecord,
  CheckResult,
  CreateRedemptionBody,
  Hex,
  PermitSignature,
  Redemption,
  RedemptionStatus,
} from "../../../shared/types.ts";
import type { App, ApproverIdentity } from "./app.ts";
import type { Attestor } from "./attestor.ts";
import type { Customers } from "./customers.ts";
import { parseWalletAddress } from "./customers.ts";
import type { Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";
import { ContractRevertError, HttpError, SanctionsUnavailableError, errorMessage } from "./errors.ts";
import { ACCOUNT, transfer } from "./ledger.ts";
import type { Mints } from "./mints.ts";
import { centsToUnits, formatSgd, unitsToCents } from "./money.ts";
import type { Recon } from "./recon.ts";
import type { FlowRunner } from "./runner.ts";
import { newId, sleep } from "./util.ts";

interface PendingReturn {
  by: string;
  reason: string;
  at: string;
}

export interface RedemptionRow {
  id: string;
  customer_id: string;
  amount_cents: unknown;
  status: RedemptionStatus;
  permit: unknown;
  permit_tx_hash: Hex | null;
  collect_tx_hash: Hex | null;
  collect_block_number: unknown;
  burn_tx_hash: Hex | null;
  burn_block_number: unknown;
  bank_txn_id: string | null;
  attestation_tx_hash: Hex | null;
  attestation_block_number: unknown;
  failure_reason: string | null;
  created_at: unknown;
  completed_at: unknown;
  wallet_address: Hex;
  payout_account_id: string;
  required_approvals: number;
  checks: unknown;
  pending_return: unknown;
  return_tx_hash: Hex | null;
  return_block_number: unknown;
  tokens_received_at: unknown;
  created_via: "showroom" | "api";
}

const COLUMNS =
  "id, customer_id, amount_cents, status, permit, permit_tx_hash, collect_tx_hash, collect_block_number, burn_tx_hash, burn_block_number, bank_txn_id, attestation_tx_hash, attestation_block_number, failure_reason, created_at, completed_at, wallet_address, payout_account_id, required_approvals, checks, pending_return, return_tx_hash, return_block_number, tokens_received_at, created_via";

const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;
const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
/** A permit must still be valid this long after it is received, to leave time to submit it. */
const PERMIT_MARGIN_SECONDS = 60;

export class Redemptions {
  constructor(
    private readonly app: App,
    private readonly runner: FlowRunner,
    private readonly customers: Customers,
    private readonly recon: Recon,
    private readonly attestor: Attestor,
    private readonly mints: Mints,
  ) {}

  /* ───────────── Reads ───────────── */

  private toRedemption(row: RedemptionRow, approvals: ApprovalRecord[]): Redemption {
    const collected = row.collect_block_number !== null;
    return {
      id: row.id,
      customerId: row.customer_id,
      amountCents: toInt(row.amount_cents),
      status: row.status,
      collectTxHash: collected ? row.collect_tx_hash : null,
      walletAddress: row.wallet_address,
      payoutAccountId: row.payout_account_id,
      requiredApprovals: row.required_approvals,
      approvals,
      returnTxHash: row.return_block_number === null ? null : row.return_tx_hash,
      trackingUrl: this.app.tracking.url(row.id),
      burnTxHash: row.burn_block_number === null ? null : row.burn_tx_hash,
      burnBlockNumber: row.burn_block_number === null ? null : toInt(row.burn_block_number),
      bankTxnId: row.bank_txn_id,
      failureReason: row.failure_reason,
      createdAt: toIso(row.created_at),
      completedAt: row.completed_at === null ? null : toIso(row.completed_at),
    };
  }

  async row(id: string, q: Queryable = this.app.db, forUpdate = false): Promise<RedemptionRow> {
    const { rows } = await q.query<RedemptionRow>(`SELECT ${COLUMNS} FROM redemptions WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [id]);
    if (!rows[0]) throw new HttpError(404, "redemption_not_found", `Redemption ${id} does not exist.`);
    return rows[0];
  }

  private async approvals(ids: string[], q: Queryable): Promise<Map<string, ApprovalRecord[]>> {
    const map = new Map<string, ApprovalRecord[]>();
    if (ids.length === 0) return map;
    const { rows } = await q.query<{ redemption_id: string; approver_id: string; approver_label: string; at: unknown }>(
      "SELECT redemption_id, approver_id, approver_label, at FROM redemption_approvals WHERE redemption_id = ANY($1::text[]) ORDER BY at",
      [ids],
    );
    for (const r of rows) {
      const list = map.get(r.redemption_id) ?? [];
      list.push({ approverId: r.approver_id, approverLabel: r.approver_label, at: toIso(r.at) });
      map.set(r.redemption_id, list);
    }
    return map;
  }

  private async hydrate(rows: RedemptionRow[], q: Queryable): Promise<Redemption[]> {
    const approvals = await this.approvals(
      rows.map((r) => r.id),
      q,
    );
    return rows.map((r) => this.toRedemption(r, approvals.get(r.id) ?? []));
  }

  async get(id: string, q: Queryable = this.app.db): Promise<Redemption> {
    return (await this.hydrate([await this.row(id, q)], q))[0];
  }

  /** Newest first. */
  async list(): Promise<Redemption[]> {
    const { rows } = await this.app.db.query<RedemptionRow>(`SELECT ${COLUMNS} FROM redemptions ORDER BY seq DESC`);
    return this.hydrate(rows, this.app.db);
  }

  async listForPartner(customerId: string, options: { limit: number; status?: RedemptionStatus }): Promise<Redemption[]> {
    const params: unknown[] = [customerId, options.limit];
    let filter = "";
    if (options.status) {
      params.push(options.status);
      filter = " AND status = $3";
    }
    const { rows } = await this.app.db.query<RedemptionRow>(
      `SELECT ${COLUMNS} FROM redemptions WHERE customer_id = $1${filter} ORDER BY seq DESC LIMIT $2`,
      params,
    );
    return this.hydrate(rows, this.app.db);
  }

  /** A partner's own redemption, or 404 (also when it belongs to somebody else). */
  async getForPartner(customerId: string, id: string): Promise<Redemption> {
    const { rows } = await this.app.db.query<RedemptionRow>(`SELECT ${COLUMNS} FROM redemptions WHERE id = $1 AND customer_id = $2`, [
      id,
      customerId,
    ]);
    if (!rows[0]) throw new HttpError(404, "not_found", `Redemption ${id} does not exist.`);
    return (await this.hydrate(rows, this.app.db))[0];
  }

  async awaitingApproval(): Promise<Redemption[]> {
    const { rows } = await this.app.db.query<RedemptionRow>(
      `SELECT ${COLUMNS} FROM redemptions WHERE status = 'awaiting_approval' AND pending_return IS NULL ORDER BY seq DESC`,
    );
    return this.hydrate(rows, this.app.db);
  }

  /* ───────────── Request ───────────── */

  private requiredApprovals(amountCents: number): number {
    return amountCents > this.app.config.policy.redemptionApprovalThresholdCents ? 1 : 0;
  }

  private normalisePermit(permit: PermitSignature): PermitSignature {
    // Wallets sign with v = 27/28; some libraries hand out the bare parity bit instead.
    const normalised: PermitSignature = { ...permit, v: permit.v < 27 ? permit.v + 27 : permit.v };
    if (normalised.v !== 27 && normalised.v !== 28) throw new HttpError(400, "invalid_permit", "permit.v must be 27 or 28.");
    return normalised;
  }

  private async insert(
    fields: { customerId: string; amountCents: number; permit: PermitSignature; walletAddress: Hex; payoutAccountId: string; checks: CheckResult[]; createdVia: "showroom" | "api" },
  ): Promise<Redemption> {
    const id = newId("redeem");
    const redemption = await this.app.bus.transaction(async (uow) => {
      await uow.q.query(
        `INSERT INTO redemptions (id, customer_id, amount_cents, status, permit, wallet_address, payout_account_id, required_approvals, checks, created_via)
         VALUES ($1, $2, $3, 'requested', $4::jsonb, $5, $6, $7, $8::jsonb, $9)`,
        [
          id,
          fields.customerId,
          fields.amountCents,
          JSON.stringify(fields.permit),
          fields.walletAddress,
          fields.payoutAccountId,
          this.requiredApprovals(fields.amountCents),
          JSON.stringify(fields.checks),
          fields.createdVia,
        ],
      );
      const created = await this.get(id, uow.q);
      await uow.emit("redeem.requested", id, { redemption: created });
      return created;
    });
    this.kick(id);
    return redemption;
  }

  /** The showroom path: the customer's first wallet, checked lightly; the contract has the last word. */
  async create(body: CreateRedemptionBody): Promise<Redemption> {
    const { app } = this;
    const customer = await this.customers.get(body.customerId);
    if (customer.status !== "active") {
      throw new HttpError(409, "customer_not_active", `Customer ${customer.id} is ${customer.status}, so cannot redeem.`);
    }
    if (body.permit.deadline <= Math.floor(Date.now() / 1000)) {
      throw new HttpError(422, "permit_expired", "The permit's deadline has already passed.");
    }
    const permit = this.normalisePermit(body.permit);
    const wallet = customer.wallets.find((w) => w.status === "active");
    if (!wallet) throw new HttpError(409, "wallet_not_active", `Customer ${customer.id} has no active wallet.`);

    const balance = await app.chain.balanceOf(wallet.address);
    if (balance < centsToUnits(body.amountCents)) {
      throw new HttpError(
        422,
        "insufficient_token_balance",
        `Wallet ${wallet.address} holds ${formatSgd(unitsToCents(balance))} of ${app.config.token.symbol}, less than the ${formatSgd(body.amountCents)} requested.`,
      );
    }
    return this.insert({
      customerId: customer.id,
      amountCents: body.amountCents,
      permit,
      walletAddress: wallet.address,
      payoutAccountId: customer.bankAccountId,
      createdVia: "showroom",
      checks: [
        { name: "Customer is active", ok: true, detail: `${customer.legalName} is active.` },
        { name: "Permit not expired", ok: true, detail: `The permit is valid until ${new Date(permit.deadline * 1000).toISOString()}.` },
        {
          name: "Balance sufficient",
          ok: true,
          detail: `${wallet.address} holds ${formatSgd(unitsToCents(balance))}, enough for ${formatSgd(body.amountCents)}.`,
        },
      ],
    });
  }

  /**
   * The partner API path. Everything that can be checked before touching the chain is checked here,
   * including the permit signature itself, so a request that is accepted will go through.
   */
  async createV1(customerId: string, body: CreateRedemptionV1Body): Promise<Redemption> {
    const { app } = this;
    const customer = await this.customers.get(customerId);
    if (customer.status !== "active") throw new HttpError(403, "forbidden", `Partner ${customerId} is ${customer.status} and cannot redeem.`);
    const address = parseWalletAddress(body.walletAddress);
    const wallet = await this.customers.wallet(customerId, address);
    if (!wallet) throw new HttpError(422, "wallet_not_registered", `Wallet ${address} is not registered to this partner.`);
    if (wallet.status !== "active") {
      throw new HttpError(409, "wallet_not_active", `Wallet ${address} is ${wallet.status}; only active wallets can redeem.`);
    }
    const { limits } = customer;
    const flows = await this.mints.flowsToday(customerId);
    if (flows + 1 > limits.maxFlowsPerDay) {
      throw new HttpError(422, "limit_exceeded", `This partner has reached ${limits.maxFlowsPerDay} mints and redemptions in the last 24 hours.`);
    }
    if (!app.sanctions.loaded) throw new SanctionsUnavailableError();
    const screened = app.sanctions.screenWallet(address);
    if (screened.hit) throw new HttpError(409, "wallet_not_active", `Wallet ${address} is listed by OFAC under "${screened.listedName}".`);

    const now = Math.floor(Date.now() / 1000);
    if (body.permit.deadline <= now + PERMIT_MARGIN_SECONDS) {
      throw new HttpError(422, "permit_expired", `The permit's deadline must be at least ${PERMIT_MARGIN_SECONDS} seconds in the future.`);
    }
    const permit = this.normalisePermit(body.permit);
    const units = centsToUnits(body.amountCents);
    const [frozen, balance, nonce] = await Promise.all([
      app.chain.isFrozen(address),
      app.chain.balanceOf(address),
      app.chain.read<bigint>("nonces", [address]),
    ]);
    if (frozen) throw new HttpError(409, "wallet_frozen", `Wallet ${address} is frozen on-chain and cannot redeem.`);
    if (balance < units) {
      throw new HttpError(
        422,
        "insufficient_token_balance",
        `Wallet ${address} holds ${formatSgd(unitsToCents(balance))} of ${app.config.token.symbol}, less than the ${formatSgd(body.amountCents)} requested.`,
      );
    }

    // The permit must be signed by the wallet itself, for exactly this amount, to the minter, at the current nonce.
    let signer: Hex;
    try {
      signer = await recoverTypedDataAddress({
        domain: { name: app.config.token.name, version: "1", chainId: app.config.chain.id, verifyingContract: app.chain.address },
        types: PERMIT_TYPES,
        primaryType: "Permit",
        message: { owner: address, spender: app.chain.roles.minter, value: units, nonce, deadline: BigInt(permit.deadline) },
        signature: { r: permit.r, s: permit.s, v: BigInt(permit.v) },
      });
    } catch (error) {
      throw new HttpError(422, "permit_invalid", `The permit signature could not be read: ${errorMessage(error)}`);
    }
    if (signer.toLowerCase() !== address.toLowerCase()) {
      throw new HttpError(
        422,
        "permit_invalid",
        `The permit was not signed by ${address} for ${formatSgd(body.amountCents)} to spender ${app.chain.roles.minter} at nonce ${nonce}.`,
      );
    }

    return this.insert({
      customerId,
      amountCents: body.amountCents,
      permit,
      walletAddress: address,
      payoutAccountId: customer.bankAccountId,
      createdVia: "api",
      checks: [
        { name: "Wallet is registered and active", ok: true, detail: `${address} is an active wallet of ${customer.legalName}.` },
        { name: "Wallet not sanctioned", ok: true, detail: `${address} is not on the OFAC SDN list.` },
        { name: "Wallet not frozen", ok: true, detail: `The contract reports ${address} as not frozen.` },
        {
          name: "Balance sufficient",
          ok: true,
          detail: `${address} holds ${formatSgd(unitsToCents(balance))}, enough for ${formatSgd(body.amountCents)}.`,
        },
        {
          name: "Permit valid",
          ok: true,
          detail: `Signed by ${address} for ${formatSgd(body.amountCents)} to ${app.chain.roles.minter}, nonce ${nonce}, valid until ${new Date(permit.deadline * 1000).toISOString()}.`,
        },
        {
          name: "Within sandbox limits",
          ok: true,
          detail: `${flows + 1} of ${limits.maxFlowsPerDay} mints and redemptions in 24 hours.`,
        },
      ],
    });
  }

  /* ───────────── The state machine ───────────── */

  kick(id: string, fromSweep = false): void {
    this.runner.kick(`redeem:${id}`, () => this.advance(id), fromSweep);
  }

  private async advance(id: string): Promise<void> {
    for (;;) {
      const row = await this.row(id);
      switch (row.status) {
        case "requested":
          try {
            await this.collect(row);
          } catch (error) {
            // Nothing has moved yet, so a refusal by the contract simply ends the redemption.
            if (!(error instanceof ContractRevertError)) throw error;
            await this.fail(row.id, error.message);
            return;
          }
          break;
        case "tokens_received":
          if (row.required_approvals > 0) await this.awaitApproval(row);
          else await this.burn(row);
          break;
        case "awaiting_approval":
          if (row.pending_return !== null) {
            await this.returnCoins(row);
            break;
          }
          return; // waits for the treasury officer
        case "approved":
          await this.burn(row);
          break;
        case "burned":
          await this.payout(row);
          break;
        case "paid_out":
          await this.finish(row);
          break;
        default:
          return; // completed, rejected or failed
      }
    }
  }

  /* ───────────── Step 1: permit + transferFrom ───────────── */

  private async collect(row: RedemptionRow): Promise<void> {
    const { app } = this;
    const amountCents = toInt(row.amount_cents);
    const units = centsToUnits(amountCents);
    const owner = row.wallet_address;
    const spender = app.chain.roles.minter;
    const permit = json<PermitSignature>(row.permit);

    let collected: TransactionReceipt | null = await app.chain.resumeTransaction(row.collect_tx_hash, "transferFrom", row.id);
    if (!collected) {
      const permitted = await app.chain.resumeTransaction(row.permit_tx_hash, "permit", row.id);
      if (!permitted) {
        await app.chain.send("minter", "permit", [owner, spender, units, BigInt(permit.deadline), permit.v, permit.r, permit.s], {
          flowId: row.id,
          onSigned: async (hash) => {
            await app.db.query("UPDATE redemptions SET permit_tx_hash = $2 WHERE id = $1", [row.id, hash]);
          },
        });
      }
      // A frozen wallet is refused here, by the contract, with AccountFrozen.
      collected = await app.chain.send("minter", "transferFrom", [owner, spender, units], {
        flowId: row.id,
        onSigned: async (hash) => {
          await app.db.query("UPDATE redemptions SET collect_tx_hash = $2 WHERE id = $1", [row.id, hash]);
        },
      });
    }

    const mined = collected;
    await app.bus.transaction(async (uow) => {
      const updated = await uow.q.query(
        `UPDATE redemptions SET status = 'tokens_received', collect_tx_hash = $2, collect_block_number = $3, tokens_received_at = clock_timestamp()
          WHERE id = $1 AND status = 'requested' RETURNING id`,
        [row.id, mined.transactionHash, Number(mined.blockNumber)],
      );
      if (updated.rows.length === 0) return;
      await uow.emit("redeem.tokens.received", row.id, {
        redemptionId: row.id,
        txHash: mined.transactionHash,
        blockNumber: Number(mined.blockNumber),
        amountCents,
      });
      await app.ledger.post(uow, {
        flowId: row.id,
        description: `Collected ${formatSgd(amountCents)} of ${app.config.token.symbol} from ${owner} for redemption; held by the issuer (tx ${mined.transactionHash})`,
        idempotencyKey: `collect:${row.id}`,
        lines: transfer(ACCOUNT.TOKENS_OUTSTANDING, ACCOUNT.TOKENS_HELD, amountCents),
      });
    });
  }

  private async fail(id: string, reason: string): Promise<void> {
    await this.app.bus.transaction(async (uow) => {
      const updated = await uow.q.query(
        `UPDATE redemptions SET status = 'failed', failure_reason = $2, completed_at = clock_timestamp()
          WHERE id = $1 AND status = 'requested' RETURNING id`,
        [id, reason],
      );
      if (updated.rows.length > 0) await uow.emit("redeem.failed", id, { redemptionId: id, reason });
    });
    this.app.warn(`redemption ${id} failed: ${reason}`);
  }

  /* ───────────── Step 2: approval above the threshold ───────────── */

  private async awaitApproval(row: RedemptionRow): Promise<void> {
    await this.app.bus.transaction(async (uow) => {
      const updated = await uow.q.query(
        "UPDATE redemptions SET status = 'awaiting_approval' WHERE id = $1 AND status = 'tokens_received' RETURNING id",
        [row.id],
      );
      if (updated.rows.length > 0) await uow.emit("redeem.awaiting_approval", row.id, { redemption: await this.get(row.id, uow.q) });
    });
  }

  private approverLabel(approverId: string, displayName: string | null): string {
    const label = this.app.config.policy.approvers.find((a) => a.id === approverId)?.label ?? approverId;
    return displayName ? `${label} (${displayName})` : label;
  }

  private requireRedemptionApprover(identity: ApproverIdentity): string {
    const needed = this.app.config.policy.redemptionApproverId;
    if (!identity.approverIds.includes(needed)) {
      throw new HttpError(403, "forbidden", `Redemptions above the threshold are approved by the ${this.approverLabel(needed, null).toLowerCase()} only.`);
    }
    return needed;
  }

  async approve(id: string, identity: ApproverIdentity): Promise<Redemption> {
    const approverId = this.requireRedemptionApprover(identity);
    const redemption = await this.app.bus.transaction(async (uow) => {
      const row = await this.row(id, uow.q, true);
      if (row.status !== "awaiting_approval" || row.pending_return !== null) {
        throw new HttpError(409, "invalid_state", `Redemption ${id} is ${row.status}, not awaiting approval.`);
      }
      const inserted = await uow.q.query(
        `INSERT INTO redemption_approvals (redemption_id, actor_id, approver_id, approver_label) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING RETURNING actor_id`,
        [id, identity.actorId, approverId, this.approverLabel(approverId, identity.displayName)],
      );
      if (inserted.rows.length === 0) throw new HttpError(409, "approver_already_approved", "You have already approved this redemption.");
      const count = toInt((await uow.q.query<{ n: unknown }>("SELECT COUNT(*) AS n FROM redemption_approvals WHERE redemption_id = $1", [id])).rows[0].n);
      await uow.emit("redeem.approval.recorded", id, { redemptionId: id, approverId, approvals: count, required: row.required_approvals });
      if (count >= row.required_approvals) await uow.q.query("UPDATE redemptions SET status = 'approved' WHERE id = $1", [id]);
      return this.get(id, uow.q);
    });
    if (redemption.status === "approved") this.kick(id);
    return redemption;
  }

  /** Rejects a held redemption: the coins go back to the wallet in a real transaction before this returns. */
  async reject(id: string, identity: ApproverIdentity, reason: string): Promise<Redemption> {
    const approverId = this.requireRedemptionApprover(identity);
    const label = this.approverLabel(approverId, identity.displayName);
    return this.runner.exclusive(
      `redeem:${id}`,
      async () => {
        await this.app.bus.transaction(async (uow) => {
          const row = await this.row(id, uow.q, true);
          if (row.status !== "awaiting_approval" || row.pending_return !== null) {
            throw new HttpError(409, "invalid_state", `Redemption ${id} is ${row.status}, not awaiting approval.`);
          }
          const pending: PendingReturn = { by: identity.actorId, reason: `Rejected by ${label}: ${reason}`, at: new Date().toISOString() };
          await uow.q.query("UPDATE redemptions SET pending_return = $2::jsonb WHERE id = $1", [id, JSON.stringify(pending)]);
        });
        // The decision is durable: a passing hiccup is retried here a couple of times, and if the
        // return still cannot be sent, the sweep sends it later.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await this.returnCoins(await this.row(id));
            break;
          } catch (error) {
            if (error instanceof ContractRevertError || attempt === 3) {
              this.app.warn(`redemption ${id}: returning the coins will be retried by the sweep (${errorMessage(error)})`);
              break;
            }
            await sleep(1_000 * attempt);
          }
        }
        return this.get(id);
      },
      () => new HttpError(409, "redemption_busy", `Redemption ${id} is being processed right now. Try again.`),
    );
  }

  /** The minter transfers the held coins back to the wallet they came from. */
  private async returnCoins(row: RedemptionRow): Promise<void> {
    const { app } = this;
    const pending = json<PendingReturn>(row.pending_return);
    const amountCents = toInt(row.amount_cents);
    let receipt: TransactionReceipt | null = await app.chain.resumeTransaction(row.return_tx_hash, "transfer", row.id);
    if (!receipt) {
      receipt = await app.chain.send("minter", "transfer", [row.wallet_address, centsToUnits(amountCents)], {
        flowId: row.id,
        onSigned: async (hash) => {
          await app.db.query("UPDATE redemptions SET return_tx_hash = $2 WHERE id = $1", [row.id, hash]);
        },
      });
    }
    const mined = receipt;
    await app.bus.transaction(async (uow) => {
      const updated = await uow.q.query(
        `UPDATE redemptions
            SET status = 'rejected', return_tx_hash = $2, return_block_number = $3, failure_reason = $4, pending_return = NULL,
                completed_at = clock_timestamp()
          WHERE id = $1 AND status = 'awaiting_approval' RETURNING id`,
        [row.id, mined.transactionHash, Number(mined.blockNumber), pending.reason],
      );
      if (updated.rows.length === 0) return;
      await app.ledger.post(uow, {
        flowId: row.id,
        description: `Returned ${formatSgd(amountCents)} of ${app.config.token.symbol} to ${row.wallet_address} after the redemption was rejected (tx ${mined.transactionHash})`,
        idempotencyKey: `return:${row.id}`,
        lines: transfer(ACCOUNT.TOKENS_HELD, ACCOUNT.TOKENS_OUTSTANDING, amountCents),
      });
      await uow.emit("redeem.rejected", row.id, { redemption: await this.get(row.id, uow.q), returnTxHash: mined.transactionHash });
    });
    await this.recon.run(row.id);
    app.log(`redemption ${row.id} rejected: ${formatSgd(amountCents)} returned to ${row.wallet_address}`);
  }

  /* ───────────── Step 3: burn ───────────── */

  private async burn(row: RedemptionRow): Promise<void> {
    const { app } = this;
    const amountCents = toInt(row.amount_cents);

    await app.books.run(async () => {
      let receipt: TransactionReceipt | null = await app.chain.resumeTransaction(row.burn_tx_hash, "burn", row.id);
      if (!receipt) {
        receipt = await app.chain.send("minter", "burn", [centsToUnits(amountCents)], {
          flowId: row.id,
          onSigned: async (hash) => {
            await app.db.query("UPDATE redemptions SET burn_tx_hash = $2 WHERE id = $1", [row.id, hash]);
          },
        });
      }
      const mined = receipt;
      const supply = await app.chain.totalSupply(mined.blockNumber);
      await app.bus.transaction(async (uow) => {
        const updated = await uow.q.query(
          `UPDATE redemptions SET status = 'burned', burn_tx_hash = $2, burn_block_number = $3
            WHERE id = $1 AND status IN ('tokens_received', 'approved') RETURNING id`,
          [row.id, mined.transactionHash, Number(mined.blockNumber)],
        );
        if (updated.rows.length === 0) return;
        await uow.emit("redeem.burn.confirmed", row.id, {
          redemptionId: row.id,
          txHash: mined.transactionHash,
          blockNumber: Number(mined.blockNumber),
          totalSupplyCents: unitsToCents(supply),
        });
        // Coins collected before this release sit in "Tokens held"; older ones were never moved there.
        const held = await uow.q.query("SELECT 1 FROM ledger_entries WHERE idempotency_key = $1", [`collect:${row.id}`]);
        await app.ledger.post(uow, {
          flowId: row.id,
          description: `Burned ${formatSgd(amountCents)} of ${app.config.token.symbol} for redemption (tx ${mined.transactionHash})`,
          idempotencyKey: `burn:${row.id}`,
          lines: transfer(held.rows.length > 0 ? ACCOUNT.TOKENS_HELD : ACCOUNT.TOKENS_OUTSTANDING, ACCOUNT.REDEMPTION_PAYABLE, amountCents),
        });
      });
    });
  }

  /* ───────────── Step 4: pay the partner ───────────── */

  private async payout(row: RedemptionRow): Promise<void> {
    const { app } = this;
    const amountCents = toInt(row.amount_cents);
    const customer = await this.customers.get(row.customer_id);

    await app.books.run(async () => {
      const txn = await app.bank.payout(
        {
          fromAccountId: app.trustAccountId,
          toAccountId: row.payout_account_id,
          amountCents,
          reference: `Redemption ${row.id} of ${app.config.token.symbol}`,
        },
        `payout:${row.id}`,
      );
      const trustBalanceCents = (await app.bank.getAccount(app.trustAccountId)).account.balanceCents;
      await app.bus.transaction(async (uow) => {
        await uow.q.query("UPDATE redemptions SET status = 'paid_out', bank_txn_id = $2 WHERE id = $1 AND status = 'burned'", [
          row.id,
          txn.id,
        ]);
        await uow.emit("redeem.payout.sent", row.id, {
          redemptionId: row.id,
          bankTxnId: txn.id,
          amountCents,
          toAccountId: row.payout_account_id,
          trustBalanceCents,
        });
        await app.ledger.post(uow, {
          flowId: row.id,
          description: `Paid ${formatSgd(amountCents)} to ${customer.legalName} for redemption (bank txn ${txn.id})`,
          idempotencyKey: `payout:${row.id}`,
          lines: transfer(ACCOUNT.REDEMPTION_PAYABLE, ACCOUNT.RESERVE_CASH, amountCents),
        });
      });
    });
  }

  /* ───────────── Step 5: fresh attestation, reconciliation, done ───────────── */

  private async finish(row: RedemptionRow): Promise<void> {
    const { app } = this;

    if (row.attestation_block_number === null) {
      // Reserves went down with the payout, so the on-chain figure is brought down with them.
      let receipt = await app.chain.resumeTransaction(row.attestation_tx_hash, "attestReserves", row.id);
      let bankBalanceCents: number;
      if (receipt) {
        bankBalanceCents = await this.attestor.figureAt(receipt);
      } else {
        ({ receipt, bankBalanceCents } = await this.attestor.post(async (hash) => {
          await app.db.query("UPDATE redemptions SET attestation_tx_hash = $2 WHERE id = $1", [row.id, hash]);
        }, row.id));
      }
      const mined = receipt;
      await app.bus.transaction(async (uow) => {
        await uow.q.query("UPDATE redemptions SET attestation_tx_hash = $2, attestation_block_number = $3 WHERE id = $1", [
          row.id,
          mined.transactionHash,
          Number(mined.blockNumber),
        ]);
        await uow.emit("attestation.confirmed", row.id, {
          mintRequestId: null,
          attestedReservesCents: bankBalanceCents,
          bankBalanceCents,
          txHash: mined.transactionHash,
          blockNumber: Number(mined.blockNumber),
        });
      });
    }

    await this.recon.run(row.id);

    await app.bus.transaction(async (uow) => {
      const done = await uow.q.query(
        "UPDATE redemptions SET status = 'completed', completed_at = clock_timestamp() WHERE id = $1 AND status = 'paid_out' RETURNING id",
        [row.id],
      );
      if (done.rows.length > 0) await uow.emit("redeem.completed", row.id, { redemption: await this.get(row.id, uow.q) });
    });
    app.log(`redemption ${row.id} completed: ${formatSgd(toInt(row.amount_cents))}`);
  }

  /** Kicks every redemption that is not final and not waiting for a person. Also runs right after startup. */
  async sweep(): Promise<void> {
    const { rows } = await this.app.db.query<{ id: string }>(
      `SELECT id FROM redemptions
        WHERE status IN ('requested', 'tokens_received', 'approved', 'burned', 'paid_out')
           OR (status = 'awaiting_approval' AND pending_return IS NOT NULL)`,
    );
    for (const row of rows) this.kick(row.id, true);
  }
}
