/**
 * Core banking operations. Every money movement is one database transaction that
 * debits one account, credits another by the same amount, records the movement,
 * and (when the credited account has a webhook subscription) writes the webhook to the outbox.
 */
import crypto from "node:crypto";
import type { BankAccount, BankTxn } from "../../../shared/types.ts";
import type { Db, Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";

export const EXTERNAL_WORLD_ID = "external-world";

export class BankError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type AccountKind = "customer" | "trust" | "external";

interface AccountRow {
  id: string;
  owner_name: string;
  kind: AccountKind;
  secret_hash: string | null;
  allow_negative: boolean;
  balance_cents: unknown;
}

interface TxnRow {
  id: string;
  at: unknown;
  from_account_id: string;
  to_account_id: string;
  amount_cents: unknown;
  reference: string;
  virtual_account_number: string | null;
  request_hash: string | null;
}

export interface VirtualAccount {
  number: string;
  beneficiaryAccountId: string;
  reference: string;
  createdAt: string;
}

export interface WebhookPayload {
  id: string;
  type: "account.credited";
  createdAt: string;
  data: {
    accountId: string;
    txn: BankTxn;
    virtualAccount: { number: string; reference: string } | null;
    balanceAfterCents: number;
  };
}

const TXN_COLUMNS = "id, at, from_account_id, to_account_id, amount_cents, reference, virtual_account_number, request_hash";

function toAccount(row: AccountRow): BankAccount {
  return { id: row.id, ownerName: row.owner_name, balanceCents: toInt(row.balance_cents) };
}

function toTxn(row: TxnRow): BankTxn {
  return {
    id: row.id,
    at: toIso(row.at),
    fromAccountId: row.from_account_id,
    toAccountId: row.to_account_id,
    amountCents: toInt(row.amount_cents),
    reference: row.reference,
    virtualAccountNumber: row.virtual_account_number,
  };
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(9).toString("hex")}`;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

export interface MoveRequest {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  reference: string;
  virtualAccountNumber: string | null;
  kind: "sandbox_fund" | "transfer" | "payout";
  idempotencyKey: string | null;
  /** sandbox_fund only: most the receiving account may draw from the sandbox per rolling 24 hours. */
  dailyCapCents?: number;
}

export class Bank {
  /** Called after a commit that wrote to the webhook outbox. */
  onOutboxWrite: () => void = () => {};

  constructor(
    private readonly db: Db,
    private readonly maxAmountCents: number,
  ) {}

  /* ───────────── Accounts ───────────── */

  async openAccount(ownerName: string, kind: "customer" | "trust"): Promise<{ account: BankAccount; accountSecret: string | null }> {
    const id = newId("acc");
    // Customer accounts are operated with a per-account secret. Trust accounts are operated with the API key.
    const accountSecret = kind === "customer" ? crypto.randomBytes(24).toString("hex") : null;
    const { rows } = await this.db.query<AccountRow>(
      `INSERT INTO accounts (id, owner_name, kind, secret_hash) VALUES ($1, $2, $3, $4)
       RETURNING id, owner_name, kind, secret_hash, allow_negative, balance_cents`,
      [id, ownerName, kind, accountSecret ? sha256(accountSecret) : null],
    );
    return { account: toAccount(rows[0]), accountSecret };
  }

  private async findAccountRow(q: Queryable, id: string): Promise<AccountRow | null> {
    const { rows } = await q.query<AccountRow>(
      "SELECT id, owner_name, kind, secret_hash, allow_negative, balance_cents FROM accounts WHERE id = $1",
      [id],
    );
    return rows[0] ?? null;
  }

  async getAccountRow(id: string): Promise<AccountRow> {
    const row = await this.findAccountRow(this.db, id);
    if (!row) throw new BankError(404, "account_not_found", `Account ${id} does not exist.`);
    return row;
  }

  async getAccount(id: string): Promise<BankAccount> {
    return toAccount(await this.getAccountRow(id));
  }

  /** Customer-side authentication: the secret handed out when the account was opened. */
  async authenticateCustomer(accountId: string, secret: string | undefined): Promise<void> {
    const row = await this.findAccountRow(this.db, accountId);
    const ok =
      row !== null &&
      row.kind === "customer" &&
      row.secret_hash !== null &&
      typeof secret === "string" &&
      secret.length > 0 &&
      safeEqualHex(sha256(secret), row.secret_hash);
    if (!ok) {
      // Same answer whether the account is missing or the secret is wrong.
      throw new BankError(401, "invalid_account_secret", "Unknown account or wrong x-account-secret.");
    }
  }

  /** Issuer-side accounts are the trust accounts opened through the issuer API. */
  async requireTrustAccount(accountId: string): Promise<BankAccount> {
    const row = await this.getAccountRow(accountId);
    if (row.kind !== "trust") {
      throw new BankError(403, "not_a_trust_account", `Account ${accountId} is not operated through the issuer API.`);
    }
    return toAccount(row);
  }

  async sumOfAllBalances(): Promise<number> {
    const { rows } = await this.db.query<{ total: unknown }>("SELECT COALESCE(SUM(balance_cents), 0) AS total FROM accounts");
    return toInt(rows[0].total);
  }

  /* ───────────── Virtual accounts ───────────── */

  async createVirtualAccount(beneficiaryAccountId: string, reference: string): Promise<VirtualAccount> {
    await this.requireTrustAccount(beneficiaryAccountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      // 12 digits, always starting with 9 so it cannot be mistaken for an account id.
      const number = `9${crypto.randomInt(0, 100_000_000_000).toString().padStart(11, "0")}`;
      try {
        const { rows } = await this.db.query<{ number: string; beneficiary_account_id: string; reference: string; created_at: unknown }>(
          `INSERT INTO virtual_accounts (number, beneficiary_account_id, reference) VALUES ($1, $2, $3)
           RETURNING number, beneficiary_account_id, reference, created_at`,
          [number, beneficiaryAccountId, reference],
        );
        return {
          number: rows[0].number,
          beneficiaryAccountId: rows[0].beneficiary_account_id,
          reference: rows[0].reference,
          createdAt: toIso(rows[0].created_at),
        };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new BankError(500, "virtual_account_allocation_failed", "Could not allocate a unique virtual account number.");
  }

  async resolveVirtualAccount(number: string): Promise<{ number: string; beneficiaryAccountId: string; reference: string }> {
    const { rows } = await this.db.query<{ number: string; beneficiary_account_id: string; reference: string }>(
      "SELECT number, beneficiary_account_id, reference FROM virtual_accounts WHERE number = $1",
      [number],
    );
    if (!rows[0]) throw new BankError(404, "virtual_account_not_found", `Virtual account ${number} does not exist.`);
    return { number: rows[0].number, beneficiaryAccountId: rows[0].beneficiary_account_id, reference: rows[0].reference };
  }

  /* ───────────── Webhook subscriptions ───────────── */

  async setWebhook(accountId: string, url: string): Promise<void> {
    await this.requireTrustAccount(accountId);
    await this.db.query(
      `INSERT INTO webhook_subscriptions (account_id, url) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET url = EXCLUDED.url`,
      [accountId, url],
    );
  }

  /* ───────────── Money movement ───────────── */

  async move(request: MoveRequest): Promise<{ txn: BankTxn; replayed: boolean }> {
    const { fromAccountId, toAccountId, amountCents, reference, virtualAccountNumber, kind, idempotencyKey } = request;
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > this.maxAmountCents) {
      throw new BankError(422, "invalid_amount", "amountCents must be a positive whole number of cents within the sandbox limit.");
    }
    if (fromAccountId === toAccountId) {
      throw new BankError(422, "same_account", "The sending and receiving account are the same.");
    }
    const requestHash = sha256(JSON.stringify([fromAccountId, toAccountId, amountCents, reference, virtualAccountNumber, kind]));

    const run = () =>
      this.db.tx(async (q) => {
        if (idempotencyKey) {
          const existing = await q.query<TxnRow>(
            `SELECT ${TXN_COLUMNS} FROM transactions WHERE from_account_id = $1 AND idempotency_key = $2`,
            [fromAccountId, idempotencyKey],
          );
          if (existing.rows[0]) {
            if (existing.rows[0].request_hash !== requestHash) {
              throw new BankError(409, "idempotency_key_reused", "This idempotency key was already used for a different request.");
            }
            return { txn: toTxn(existing.rows[0]), replayed: true, wroteOutbox: false };
          }
        }

        // Lock both accounts in a fixed order so concurrent movements cannot deadlock.
        const locked = await q.query<AccountRow>(
          `SELECT id, owner_name, kind, secret_hash, allow_negative, balance_cents
             FROM accounts WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
          [[fromAccountId, toAccountId]],
        );
        const from = locked.rows.find((r) => r.id === fromAccountId);
        const to = locked.rows.find((r) => r.id === toAccountId);
        if (!from) throw new BankError(404, "account_not_found", `Account ${fromAccountId} does not exist.`);
        if (!to) throw new BankError(404, "account_not_found", `Account ${toAccountId} does not exist.`);

        if (kind === "sandbox_fund" && request.dailyCapCents !== undefined) {
          const drawn = await q.query<{ total: unknown }>(
            `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM transactions
              WHERE kind = 'sandbox_fund' AND to_account_id = $1 AND at > now() - interval '24 hours'`,
            [toAccountId],
          );
          const already = toInt(drawn.rows[0].total);
          if (already + amountCents > request.dailyCapCents) {
            throw new BankError(
              422,
              "sandbox_fund_limit_exceeded",
              `This account has drawn ${already} cents of test money in the last 24 hours; the sandbox allows ${request.dailyCapCents} cents per account per 24 hours.`,
            );
          }
        }

        const fromBalance = toInt(from.balance_cents);
        if (!from.allow_negative && fromBalance < amountCents) {
          throw new BankError(
            422,
            "insufficient_funds",
            `Account ${fromAccountId} holds ${fromBalance} cents, which is less than the ${amountCents} cents requested.`,
          );
        }

        await q.query("UPDATE accounts SET balance_cents = balance_cents - $2 WHERE id = $1", [fromAccountId, amountCents]);
        const credited = await q.query<{ balance_cents: unknown }>(
          "UPDATE accounts SET balance_cents = balance_cents + $2 WHERE id = $1 RETURNING balance_cents",
          [toAccountId, amountCents],
        );

        const inserted = await q.query<TxnRow>(
          `INSERT INTO transactions
             (id, from_account_id, to_account_id, amount_cents, reference, virtual_account_number, kind, idempotency_key, request_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING ${TXN_COLUMNS}`,
          [newId("txn"), fromAccountId, toAccountId, amountCents, reference, virtualAccountNumber, kind, idempotencyKey, requestHash],
        );
        const txn = toTxn(inserted.rows[0]);

        // Webhook for the credited account, written atomically with the credit itself.
        const subscription = await q.query<{ url: string }>("SELECT url FROM webhook_subscriptions WHERE account_id = $1", [toAccountId]);
        let wroteOutbox = false;
        if (subscription.rows[0]) {
          let virtualAccount: { number: string; reference: string } | null = null;
          if (virtualAccountNumber) {
            const va = await q.query<{ number: string; reference: string }>(
              "SELECT number, reference FROM virtual_accounts WHERE number = $1",
              [virtualAccountNumber],
            );
            virtualAccount = va.rows[0] ?? null;
          }
          const eventId = newId("evt");
          const payload: WebhookPayload = {
            id: eventId,
            type: "account.credited",
            createdAt: txn.at,
            data: {
              accountId: toAccountId,
              txn,
              virtualAccount,
              balanceAfterCents: toInt(credited.rows[0].balance_cents),
            },
          };
          await q.query(
            "INSERT INTO webhook_outbox (id, account_id, txn_id, url, payload) VALUES ($1, $2, $3, $4, $5)",
            [eventId, toAccountId, txn.id, subscription.rows[0].url, JSON.stringify(payload)],
          );
          wroteOutbox = true;
        }

        return { txn, replayed: false, wroteOutbox };
      });

    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run();
    } catch (error) {
      // Two concurrent requests with the same idempotency key: the loser re-reads the winner's result.
      if (idempotencyKey && isUniqueViolation(error)) result = await run();
      else throw error;
    }
    if (result.wroteOutbox) this.onOutboxWrite();
    return { txn: result.txn, replayed: result.replayed };
  }

  async getTxn(id: string): Promise<BankTxn> {
    const { rows } = await this.db.query<TxnRow>(`SELECT ${TXN_COLUMNS} FROM transactions WHERE id = $1`, [id]);
    if (!rows[0]) throw new BankError(404, "transaction_not_found", `Transaction ${id} does not exist.`);
    return toTxn(rows[0]);
  }

  /** Newest first. */
  async statement(accountId: string, limit: number): Promise<BankTxn[]> {
    const { rows } = await this.db.query<TxnRow>(
      `SELECT ${TXN_COLUMNS} FROM transactions
        WHERE from_account_id = $1 OR to_account_id = $1
        ORDER BY seq DESC LIMIT $2`,
      [accountId, limit],
    );
    return rows.map(toTxn);
  }
}
