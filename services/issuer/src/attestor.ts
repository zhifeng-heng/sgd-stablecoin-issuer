/**
 * The attestor: reads the trust account balance from the bank API and posts that figure
 * on-chain with its own key.
 *
 * Two rules keep the on-chain figure honest:
 *   - before every mint, the current balance is attested (the mint flow does that);
 *   - whenever cash leaves the trust account (redemption payout, refund, returned deposit),
 *     the figure is brought down again, so it never overstates what the bank actually holds.
 */
import type { TransactionReceipt } from "viem";
import type { Hex } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import { errorMessage } from "./errors.ts";
import { centsToUnits, formatSgd, unitsToCents } from "./money.ts";

export class Attestor {
  private inFlight = 0;
  private overstatedSweeps = 0;
  private lastWatchAt = 0;

  constructor(private readonly app: App) {}

  /** Reads the balance from the bank, sends `attestReserves`, and waits for it to be mined. */
  async post(
    onSigned?: (hash: Hex) => Promise<void>,
    flowId?: string | null,
  ): Promise<{ receipt: TransactionReceipt; bankBalanceCents: number }> {
    const { app } = this;
    this.inFlight++;
    try {
      const { account, asOf } = await app.bank.getAccount(app.trustAccountId);
      const receipt = await app.chain.send(
        "attestor",
        "attestReserves",
        [centsToUnits(account.balanceCents), `${app.config.bank.name} trust account ${account.id} balance as of ${asOf}`],
        { onSigned, flowId },
      );
      return { receipt, bankBalanceCents: account.balanceCents };
    } finally {
      this.inFlight--;
    }
  }

  /** The figure a mined attestation put on-chain, for steps resumed after a restart. */
  async figureAt(receipt: TransactionReceipt): Promise<number> {
    return unitsToCents(await this.app.chain.read<bigint>("attestedReserves", [], receipt.blockNumber));
  }

  private async overstatedBy(): Promise<number> {
    const [{ account }, attested] = await Promise.all([
      this.app.bank.getAccount(this.app.trustAccountId),
      this.app.chain.read<bigint>("attestedReserves"),
    ]);
    return unitsToCents(attested) - account.balanceCents;
  }

  /**
   * After cash has left the trust account: if the on-chain figure is now higher than the bank
   * balance, post the lower figure and emit `attestation.confirmed`. Returns true if it posted.
   */
  async lowerIfOverstated(flowId: string | null): Promise<boolean> {
    if ((await this.overstatedBy()) <= 0) return false;
    const { receipt, bankBalanceCents } = await this.post(undefined, flowId);
    await this.app.bus.emit("attestation.confirmed", flowId, {
      mintRequestId: null,
      attestedReservesCents: bankBalanceCents,
      bankBalanceCents,
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    this.app.log(`attested reserves lowered to ${formatSgd(bankBalanceCents)} after cash left the trust account`);
    return true;
  }

  /**
   * Safety net, run by the periodic sweep at most every `attestationWatchdogMs`: if the on-chain
   * figure has overstated the bank balance for two checks in a row while no attestation is on its way
   * (a step interrupted by a restart, or an attestation that could not be sent at the time), correct it.
   */
  async watchdog(): Promise<void> {
    if (Date.now() - this.lastWatchAt < this.app.config.attestationWatchdogMs) return;
    this.lastWatchAt = Date.now();
    try {
      if (this.inFlight > 0 || (await this.overstatedBy()) <= 0) {
        this.overstatedSweeps = 0;
        return;
      }
      if (++this.overstatedSweeps < 2 || this.inFlight > 0) return;
      this.overstatedSweeps = 0;
      await this.lowerIfOverstated(null);
    } catch (error) {
      this.app.warn(`attestation watchdog: ${errorMessage(error)}`);
    }
  }
}
