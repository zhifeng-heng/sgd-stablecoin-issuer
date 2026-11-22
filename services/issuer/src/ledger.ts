/**
 * Double-entry ledger in SQL.
 *
 * Every entry's debits equal its credits. That is checked here before writing and again by the
 * database at commit time (constraint triggers in the migration), and posted entries are append-only.
 * Each real-world step is posted under an idempotency key, so a retried step can never post twice.
 */
import type { LedgerAccount, LedgerEntry, LedgerLine, LedgerSummary } from "../../../shared/types.ts";
import type { Queryable } from "./db.ts";
import { toInt, toIso } from "./db.ts";
import type { UnitOfWork } from "./events.ts";
import { newId } from "./util.ts";

export const ACCOUNT = {
  /** Asset: cash in the trust account at the bank. */
  RESERVE_CASH: "1000",
  /** Liability: tokens in circulation. */
  TOKENS_OUTSTANDING: "2000",
  /** Liability: tokens collected from a wallet for redemption, held by the minter address until burned or returned. */
  TOKENS_HELD: "2050",
  /** Liability: cash received, tokens not yet minted. */
  MINT_PENDING: "2100",
  /** Liability: tokens burned, cash not yet paid out. */
  REDEMPTION_PAYABLE: "2200",
  /** Liability: deposits that could not be matched to a customer and are being sent back. */
  UNALLOCATED: "2900",
} as const;

export interface PostingLine {
  accountCode: string;
  debitCents?: number;
  creditCents?: number;
}

export interface Posting {
  flowId: string | null;
  description: string;
  /** Unique per real-world step, e.g. "mint:<mint request id>". */
  idempotencyKey: string;
  lines: PostingLine[];
}

/** Dr `debit` / Cr `credit` for the same amount: the shape of every posting in this system. */
export function transfer(debitAccount: string, creditAccount: string, amountCents: number): PostingLine[] {
  return [
    { accountCode: debitAccount, debitCents: amountCents },
    { accountCode: creditAccount, creditCents: amountCents },
  ];
}

export class Ledger {
  /**
   * Posts one entry inside the caller's transaction and emits `ledger.posted`.
   * Returns null (and posts nothing) when this idempotency key has been posted before.
   */
  async post(uow: UnitOfWork, posting: Posting): Promise<LedgerEntry | null> {
    let debits = 0;
    let credits = 0;
    for (const line of posting.lines) {
      const debit = line.debitCents ?? 0;
      const credit = line.creditCents ?? 0;
      if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit) || debit < 0 || credit < 0) {
        throw new Error(`Ledger amounts must be non-negative whole cents (entry "${posting.description}").`);
      }
      if (debit > 0 === credit > 0) {
        throw new Error(`A ledger line is either a debit or a credit (entry "${posting.description}").`);
      }
      debits += debit;
      credits += credit;
    }
    if (posting.lines.length < 2 || debits !== credits || debits === 0) {
      throw new Error(`Ledger entry "${posting.description}" does not balance: debits ${debits}, credits ${credits}.`);
    }

    const id = newId("le");
    const inserted = await uow.q.query<{ id: string; at: unknown }>(
      `INSERT INTO ledger_entries (id, flow_id, description, idempotency_key) VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id, at`,
      [id, posting.flowId, posting.description, posting.idempotencyKey],
    );
    if (inserted.rows.length === 0) return null;

    const names = await this.accountNames(uow.q);
    const lines: LedgerLine[] = [];
    for (const [index, line] of posting.lines.entries()) {
      const name = names.get(line.accountCode);
      if (!name) throw new Error(`Unknown ledger account ${line.accountCode}.`);
      await uow.q.query(
        "INSERT INTO ledger_lines (entry_id, line_no, account_code, debit_cents, credit_cents) VALUES ($1, $2, $3, $4, $5)",
        [id, index + 1, line.accountCode, line.debitCents ?? 0, line.creditCents ?? 0],
      );
      lines.push({
        accountCode: line.accountCode,
        accountName: name,
        debitCents: line.debitCents ?? 0,
        creditCents: line.creditCents ?? 0,
      });
    }

    const entry: LedgerEntry = {
      id,
      at: toIso(inserted.rows[0].at),
      flowId: posting.flowId,
      description: posting.description,
      lines,
    };
    await uow.emit("ledger.posted", posting.flowId, { entry });
    return entry;
  }

  private async accountNames(q: Queryable): Promise<Map<string, string>> {
    const { rows } = await q.query<{ code: string; name: string }>("SELECT code, name FROM ledger_accounts");
    return new Map(rows.map((r) => [r.code, r.name]));
  }

  /** Natural-side balances: debits minus credits for assets, credits minus debits for liabilities. */
  async accounts(q: Queryable): Promise<LedgerAccount[]> {
    const { rows } = await q.query<{ code: string; name: string; type: "asset" | "liability"; debits: unknown; credits: unknown }>(
      `SELECT a.code, a.name, a.type,
              COALESCE(SUM(l.debit_cents), 0)  AS debits,
              COALESCE(SUM(l.credit_cents), 0) AS credits
         FROM ledger_accounts a
         LEFT JOIN ledger_lines l ON l.account_code = a.code
        GROUP BY a.code, a.name, a.type
        ORDER BY a.code`,
    );
    return rows.map((r) => {
      const debits = toInt(r.debits);
      const credits = toInt(r.credits);
      return {
        code: r.code,
        name: r.name,
        type: r.type,
        balanceCents: r.type === "asset" ? debits - credits : credits - debits,
      };
    });
  }

  async balances(q: Queryable): Promise<Record<string, number>> {
    return Object.fromEntries((await this.accounts(q)).map((a) => [a.code, a.balanceCents]));
  }

  /** Accounts with balances, and the newest `limit` entries (newest first). */
  async summary(q: Queryable, limit: number): Promise<LedgerSummary> {
    const accounts = await this.accounts(q);
    const entries = await q.query<{ id: string; at: unknown; flow_id: string | null; description: string }>(
      "SELECT id, at, flow_id, description FROM ledger_entries ORDER BY seq DESC LIMIT $1",
      [limit],
    );
    if (entries.rows.length === 0) return { accounts, entries: [] };

    const lines = await q.query<{ entry_id: string; account_code: string; name: string; debit_cents: unknown; credit_cents: unknown }>(
      `SELECT l.entry_id, l.account_code, a.name, l.debit_cents, l.credit_cents
         FROM ledger_lines l JOIN ledger_accounts a ON a.code = l.account_code
        WHERE l.entry_id = ANY($1::text[])
        ORDER BY l.entry_id, l.line_no`,
      [entries.rows.map((e) => e.id)],
    );
    const byEntry = new Map<string, LedgerLine[]>();
    for (const line of lines.rows) {
      const list = byEntry.get(line.entry_id) ?? [];
      list.push({
        accountCode: line.account_code,
        accountName: line.name,
        debitCents: toInt(line.debit_cents),
        creditCents: toInt(line.credit_cents),
      });
      byEntry.set(line.entry_id, list);
    }
    return {
      accounts,
      entries: entries.rows.map((e) => ({
        id: e.id,
        at: toIso(e.at),
        flowId: e.flow_id,
        description: e.description,
        lines: byEntry.get(e.id) ?? [],
      })),
    };
  }
}
