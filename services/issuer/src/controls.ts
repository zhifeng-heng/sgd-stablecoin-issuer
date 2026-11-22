/**
 * Operator controls and the unbacked-mint guard demonstration.
 * Each control is one real transaction from the key that holds that duty, awaited until mined.
 */
import { getAddress, isAddress } from "viem";
import type { EventMap, Hex } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import { ContractRevertError, HttpError } from "./errors.ts";
import { centsToUnits, formatSgd, unitsToCents } from "./money.ts";

function parseAddress(value: string): Hex {
  if (!isAddress(value, { strict: false })) throw new HttpError(400, "invalid_address", "address is not a valid 0x address.");
  return getAddress(value);
}

/** A refusal by the contract becomes a 409 carrying the decoded revert reason. */
async function refusalAsHttp<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof ContractRevertError) throw new HttpError(409, "contract_reverted", error.message);
    throw error;
  }
}

export class Controls {
  constructor(private readonly app: App) {}

  async freeze(address: string): Promise<{ txHash: Hex }> {
    const account = parseAddress(address);
    const receipt = await refusalAsHttp(() => this.app.chain.send("compliance", "freeze", [account]));
    await this.app.bus.emit("control.frozen", null, {
      address: account,
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    return { txHash: receipt.transactionHash };
  }

  async unfreeze(address: string): Promise<{ txHash: Hex }> {
    const account = parseAddress(address);
    const receipt = await refusalAsHttp(() => this.app.chain.send("compliance", "unfreeze", [account]));
    await this.app.bus.emit("control.unfrozen", null, {
      address: account,
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    return { txHash: receipt.transactionHash };
  }

  async pause(): Promise<{ txHash: Hex }> {
    const receipt = await refusalAsHttp(() => this.app.chain.send("pauser", "pause", []));
    await this.app.bus.emit("control.paused", null, {
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    return { txHash: receipt.transactionHash };
  }

  async unpause(): Promise<{ txHash: Hex }> {
    const receipt = await refusalAsHttp(() => this.app.chain.send("pauser", "unpause", []));
    await this.app.bus.emit("control.unpaused", null, {
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    return { txHash: receipt.transactionHash };
  }

  /** The master minter resets the minter's remaining allowance. */
  async setMinterAllowance(allowanceCents: number): Promise<{ txHash: Hex }> {
    const { chain } = this.app;
    const receipt = await refusalAsHttp(() =>
      chain.send("masterMinter", "configureMinter", [chain.roles.minter, centsToUnits(allowanceCents)]),
    );
    const allowance = await chain.minterAllowance(receipt.blockNumber);
    await this.app.bus.emit("control.allowance.set", null, {
      minterAllowanceCents: unitsToCents(allowance),
      txHash: receipt.transactionHash,
      blockNumber: Number(receipt.blockNumber),
    });
    return { txHash: receipt.transactionHash };
  }

  /**
   * Sends a real `mint` that goes beyond the attested reserves, from the real minter key.
   * It is simulated first to capture the contract's decoded revert reason, then broadcast with a
   * fixed gas limit so the reverted transaction lands in a block where anyone can look it up.
   */
  async unbackedMint(amountCents: number): Promise<EventMap["guard.unbacked_mint.rejected"]> {
    const { chain, config } = this.app;
    const units = centsToUnits(amountCents);
    const to = chain.roles.minter;

    // The minter and attestor keys are held for the whole attempt: no attestation can raise the
    // reserves and no burn can lower the supply between the simulation and the block that mines
    // the transaction. What the simulation refuses, the chain therefore refuses too.
    const result = await chain.exclusive(["minter", "attestor"], async () => {
      const stats = await chain.tokenStats();
      const headroomCents = stats.attestedReservesCents - stats.totalSupplyCents;
      if (amountCents <= headroomCents) {
        // This would be a mint the contract allows. It must never be sent: no deposit stands behind it.
        throw new HttpError(
          422,
          "amount_within_reserves",
          `${formatSgd(amountCents)} would not exceed the attested reserves (${formatSgd(stats.attestedReservesCents)} attested, ${formatSgd(stats.totalSupplyCents)} in supply). Ask for more than ${formatSgd(Math.max(headroomCents, 0))}.`,
        );
      }

      let revertReason: string | null = null;
      try {
        await chain.simulate("minter", "mint", [to, units]);
      } catch (error) {
        if (!(error instanceof ContractRevertError)) throw error;
        revertReason = error.reason;
      }
      if (revertReason === null) {
        throw new HttpError(409, "guard_not_triggered", "The contract did not refuse this mint in simulation, so it was not sent.");
      }

      const receipt = await chain.sendUnqueued("minter", "mint", [to, units], {
        expectRevert: true,
        gas: config.chain.guardGasLimit,
      });
      if (receipt.status === "success") {
        // Not reachable while both keys are held, but if tokens ever do appear here they are destroyed at once.
        await chain.sendUnqueued("minter", "burn", [units]);
        throw new Error(`Unbacked mint ${receipt.transactionHash} was mined successfully and has been burned again. Investigate.`);
      }

      const after = await chain.tokenStats(receipt.blockNumber);
      return {
        attemptedCents: amountCents,
        attestedReservesCents: after.attestedReservesCents,
        totalSupplyCents: after.totalSupplyCents,
        revertReason,
        txHash: receipt.transactionHash,
        blockNumber: Number(receipt.blockNumber),
      } satisfies EventMap["guard.unbacked_mint.rejected"];
    });

    await this.app.bus.emit("guard.unbacked_mint.rejected", null, result);
    return result;
  }
}
