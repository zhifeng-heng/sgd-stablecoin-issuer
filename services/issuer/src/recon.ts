/**
 * Reconciliation of three independent sources:
 *   the bank's balance, read live from the bank API,
 *   our own ledger,
 *   totalSupply(), read live from the chain.
 *
 * Balanced when  bankReserve = onchainSupply + pendingMint + pendingPayout,
 * and the ledger agrees with both the bank (cash) and the chain (tokens outstanding).
 */
import type { Reconciliation } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import { ACCOUNT } from "./ledger.ts";
import { formatSgd, hasSubCentDust, unitsToCents } from "./money.ts";
import { sleep } from "./util.ts";

export class Recon {
  constructor(private readonly app: App) {}

  private async compute(): Promise<Reconciliation> {
    const { chain, bank, ledger, db, trustAccountId } = this.app;
    const blockNumber = await chain.client.getBlockNumber();
    const [bankAccount, balances, supplyUnits] = await Promise.all([
      bank.getAccount(trustAccountId),
      ledger.balances(db),
      chain.totalSupply(blockNumber),
    ]);

    const bankReserveCents = bankAccount.account.balanceCents;
    const onchainSupplyCents = unitsToCents(supplyUnits);
    // Coins held for a redemption still exist on-chain, so they count as outstanding until burned.
    const ledgerLiabilityCents = (balances[ACCOUNT.TOKENS_OUTSTANDING] ?? 0) + (balances[ACCOUNT.TOKENS_HELD] ?? 0);
    const pendingMintCents = balances[ACCOUNT.MINT_PENDING] ?? 0;
    const pendingPayoutCents = balances[ACCOUNT.REDEMPTION_PAYABLE] ?? 0;
    const ledgerCashCents = balances[ACCOUNT.RESERVE_CASH] ?? 0;
    const unallocatedCents = balances[ACCOUNT.UNALLOCATED] ?? 0;

    const problems: string[] = [];
    const expected = onchainSupplyCents + pendingMintCents + pendingPayoutCents;
    if (bankReserveCents !== expected) {
      problems.push(
        `the bank holds ${formatSgd(bankReserveCents)} but on-chain supply plus pending mints plus pending payouts is ${formatSgd(expected)} (difference ${formatSgd(bankReserveCents - expected)})`,
      );
    }
    if (ledgerLiabilityCents !== onchainSupplyCents) {
      problems.push(
        `the ledger shows ${formatSgd(ledgerLiabilityCents)} of tokens outstanding but the chain reports a supply of ${formatSgd(onchainSupplyCents)}`,
      );
    }
    if (ledgerCashCents !== bankReserveCents) {
      problems.push(
        `the ledger shows ${formatSgd(ledgerCashCents)} of reserve cash but the bank reports ${formatSgd(bankReserveCents)}`,
      );
    }
    if (unallocatedCents !== 0) {
      problems.push(`${formatSgd(unallocatedCents)} of unmatched deposits is waiting to be returned to its sender`);
    }
    if (hasSubCentDust(supplyUnits)) problems.push("the on-chain supply is not a whole number of cents");

    const balanced = problems.length === 0;
    return {
      checkedAt: new Date().toISOString(),
      blockNumber: Number(blockNumber),
      bankReserveCents,
      ledgerLiabilityCents,
      onchainSupplyCents,
      pendingMintCents,
      pendingPayoutCents,
      status: balanced ? "balanced" : "break",
      note: balanced
        ? `Bank reserve ${formatSgd(bankReserveCents)} = on-chain supply ${formatSgd(onchainSupplyCents)} + pending mints ${formatSgd(pendingMintCents)} + pending payouts ${formatSgd(pendingPayoutCents)}. The ledger agrees with both the bank and the chain.`
        : `Break: ${problems.join("; ")}.`,
    };
  }

  /** A break is only reported if it is still there on a second look. */
  private async computeSettled(): Promise<Reconciliation> {
    let recon = await this.compute();
    if (recon.status === "break") {
      // A deposit that the bank has booked but whose webhook is still in flight makes the sources
      // disagree for a moment. That is not a break, so look again before saying so.
      await sleep(500);
      recon = await this.compute();
    }
    return recon;
  }

  /** Reconciles now, stores the result and emits `recon.completed`. */
  async run(flowId: string | null, options: { emit: boolean } = { emit: true }): Promise<Reconciliation> {
    return this.app.books.run(async () => {
      const recon = await this.computeSettled();
      await this.app.bus.transaction(async (uow) => {
        await uow.q.query(
          "INSERT INTO reconciliations (flow_id, checked_at, status, data) VALUES ($1, $2, $3, $4::jsonb)",
          [flowId, recon.checkedAt, recon.status, JSON.stringify(recon)],
        );
        if (options.emit) await uow.emit("recon.completed", flowId, { recon });
      });
      return recon;
    });
  }

  private async latestStored(): Promise<Reconciliation | null> {
    const { rows } = await this.app.db.query<{ data: unknown }>("SELECT data FROM reconciliations ORDER BY seq DESC LIMIT 1");
    if (!rows[0]) return null;
    return (typeof rows[0].data === "string" ? JSON.parse(rows[0].data) : rows[0].data) as Reconciliation;
  }

  /**
   * For /api/state: a live reconciliation when no step is mid-booking, otherwise the most recent
   * stored one (its `checkedAt` and `blockNumber` say exactly when it was taken).
   */
  async current(): Promise<Reconciliation> {
    const live = this.app.books.tryRun(() => this.computeSettled());
    if (live) return live;
    return (await this.latestStored()) ?? this.app.books.run(() => this.computeSettled());
  }
}
