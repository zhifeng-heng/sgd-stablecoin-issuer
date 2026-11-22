/**
 * Follows the chain.
 *  - Derives the holder list from the token's `Transfer` logs: indexed from the deployment block on
 *    startup, then kept up to date. Logs are read with eth_getLogs over block ranges, in chunks of
 *    at most `LOG_CHUNK_BLOCKS`; when a provider refuses a range as too large the chunk is halved.
 *  - Streams `chain.block` events:
 *      local devnet:   every block, in order;
 *      any other chain: every block that holds a transaction of this token (found through its logs,
 *                       or a reverted transaction this service sent), plus the latest head at most once
 *                       per `blockTimeSeconds` (and never more often than every 2 seconds).
 *  - Only blocks that are `confirmations` deep are indexed, so the holder list agrees with the steps
 *    that count a transaction as done after that many confirmations.
 *  - RPC failures are retried with backoff; the cursor only moves forward after a range was applied.
 *
 * Reorganisations are not handled: a block once indexed is assumed final (prototype level).
 */
import { decodeEventLog, getAddress, parseAbiItem } from "viem";
import type { Log } from "viem";
import type { BlockInfo, Hex, Holder } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import { errorMessage } from "./errors.ts";
import { unitsToCents } from "./money.ts";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_BACKOFF_MS = 30_000;

/** Messages providers use when an eth_getLogs range or result is too big. */
function isRangeError(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase();
  return /range|too many|too large|exceed|limit|10000 results|query returned more|block range|response size/.test(text);
}

export class ChainWatcher {
  /** Token balances in base units by lowercased address, built purely from Transfer logs. */
  private balances = new Map<string, bigint>();
  /** Last block whose logs have been applied. */
  private cursor = 0n;
  private latest: BlockInfo | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private failures = 0;
  private notBefore = 0;
  private chunk: bigint;
  /** Highest block number streamed so far: blocks are always streamed in increasing order. */
  private streamedUpTo = 0n;
  private lastHeadStreamedAt = 0;
  /** Blocks holding a reverted transaction of ours (no logs to find them by). */
  private noted = new Set<bigint>();

  constructor(private readonly app: App) {
    this.chunk = BigInt(app.config.chain.logChunkBlocks);
    app.chain.onReceipt((receipt) => {
      if (receipt.status !== "success") this.noted.add(receipt.blockNumber);
    });
  }

  get latestBlock(): BlockInfo {
    if (!this.latest) throw new Error("Chain watcher has not been started.");
    return this.latest;
  }

  private get local(): boolean {
    return this.app.config.chain.isLocalDevnet;
  }

  /** Newest block that has the configured number of confirmations. */
  private async confirmedHead(): Promise<bigint> {
    const head = await this.app.chain.client.getBlockNumber();
    const lag = BigInt(this.app.config.chain.confirmations - 1);
    return head > lag ? head - lag : 0n;
  }

  /** Indexes everything from the deployment block to the confirmed head. */
  async init(): Promise<void> {
    const head = await this.confirmedHead();
    const from = BigInt(this.app.config.deployment.deploymentBlock);
    let start = from;
    while (start <= head) {
      const end = await this.applyRange(start, head);
      start = end + 1n;
    }
    this.cursor = head;
    this.streamedUpTo = head;
    this.latest = await this.blockInfo(head);
  }

  start(): void {
    this.timer = setInterval(() => void this.poll(), this.app.config.chain.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async blockInfo(number: bigint): Promise<BlockInfo> {
    const block = await this.app.chain.client.getBlock({ blockNumber: number });
    return {
      number: Number(block.number),
      hash: block.hash as Hex,
      timestamp: Number(block.timestamp),
      txCount: block.transactions.length,
      txHashes: block.transactions as Hex[],
    };
  }

  /**
   * Reads the token's logs from `from` up to at most `to` (one chunk), applies the Transfer logs, and
   * returns the last block covered. Shrinks the chunk and retries when the provider refuses the range.
   */
  private async applyRange(from: bigint, to: bigint, onLogs?: (logs: Log[]) => void): Promise<bigint> {
    for (;;) {
      const end = from + this.chunk - 1n < to ? from + this.chunk - 1n : to;
      let logs: Log[];
      try {
        logs = await this.app.chain.client.getLogs({ address: this.app.chain.address, fromBlock: from, toBlock: end });
      } catch (error) {
        if (this.chunk > 1n && isRangeError(error)) {
          this.chunk = this.chunk / 2n > 0n ? this.chunk / 2n : 1n;
          this.app.warn(`chain watcher: provider refused a log range (${errorMessage(error)}); now asking for ${this.chunk} blocks at a time`);
          continue;
        }
        throw error;
      }
      for (const log of logs) {
        try {
          const decoded = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
          const { from: sender, to: receiver, value } = decoded.args;
          if (sender !== ZERO) this.adjust(sender, -value);
          if (receiver !== ZERO) this.adjust(receiver, value);
        } catch {
          // another event of the token (Approval, Mint, ReservesAttested, ...): no balance change
        }
      }
      onLogs?.(logs);
      return end;
    }
  }

  private adjust(address: string, delta: bigint): void {
    const key = address.toLowerCase();
    const next = (this.balances.get(key) ?? 0n) + delta;
    if (next === 0n) this.balances.delete(key);
    else this.balances.set(key, next);
  }

  /** Processes every confirmed block after the cursor, strictly in order, with no gaps. One run at a time. */
  private poll(): Promise<void> {
    this.inFlight ??= this.pollOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Returns once every confirmed block that existed when it was called has been processed. */
  async catchUp(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    this.notBefore = 0;
    await this.poll();
  }

  private stream(info: BlockInfo): void {
    if (BigInt(info.number) <= this.streamedUpTo) return;
    this.streamedUpTo = BigInt(info.number);
    if (!this.latest || info.number >= this.latest.number) this.latest = info;
    this.app.bus.publishBlock(info);
  }

  private async pollOnce(): Promise<void> {
    if (Date.now() < this.notBefore) return;
    try {
      const head = await this.confirmedHead();
      if (this.local) {
        // Every block, one by one, as the local audience expects.
        while (this.cursor < head) {
          const next = this.cursor + 1n;
          const info = await this.blockInfo(next);
          await this.applyRange(next, next);
          this.cursor = next;
          this.stream(info);
        }
      } else {
        while (this.cursor < head) {
          const from = this.cursor + 1n;
          const ours = new Set<bigint>();
          const end = await this.applyRange(from, head, (logs) => {
            for (const log of logs) if (log.blockNumber !== null) ours.add(log.blockNumber);
          });
          for (const n of this.noted) {
            if (n >= from && n <= end) ours.add(n);
            if (n <= end) this.noted.delete(n);
          }
          for (const n of [...ours].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) this.stream(await this.blockInfo(n));
          this.cursor = end;
        }
        const everyMs = Math.max(2_000, this.app.config.chain.blockTimeSeconds * 1000);
        if (head > this.streamedUpTo && Date.now() - this.lastHeadStreamedAt >= everyMs) {
          this.lastHeadStreamedAt = Date.now();
          this.stream(await this.blockInfo(head));
        }
      }
      if (this.failures > 0) {
        this.failures = 0;
        this.app.log("chain watcher: node reachable again");
      }
    } catch (error) {
      this.failures++;
      const backoff = Math.min(MAX_BACKOFF_MS, this.app.config.chain.pollMs * 2 ** Math.min(this.failures, 6));
      this.notBefore = Date.now() + backoff;
      if (this.failures === 1 || this.failures % 10 === 0) {
        this.app.warn(`chain watcher: ${errorMessage(error)} (failure ${this.failures}, retrying in ${Math.round(backoff / 1000)}s)`);
      }
    }
  }

  /** Everyone with a non-zero balance, largest first; frozen status is read from the contract. */
  async holders(): Promise<Holder[]> {
    await this.catchUp();
    const entries = [...this.balances.entries()].filter(([, units]) => units > 0n);
    const wallets = await this.app.db.query<{ customer_id: string; wallet: string }>(
      "SELECT customer_id, lower(address) AS wallet FROM customer_wallets WHERE status = 'active'",
    );
    const customerByWallet = new Map(wallets.rows.map((w) => [w.wallet, w.customer_id]));

    const holders = await Promise.all(
      entries.map(async ([address, units]) => ({
        address: getAddress(address) as Hex,
        units,
        frozen: await this.app.chain.isFrozen(address as Hex),
        customerId: customerByWallet.get(address) ?? null,
      })),
    );
    holders.sort((a, b) => (a.units === b.units ? a.address.localeCompare(b.address) : a.units > b.units ? -1 : 1));
    return holders.map((h) => ({
      address: h.address,
      balanceCents: unitsToCents(h.units),
      frozen: h.frozen,
      customerId: h.customerId,
    }));
  }
}
