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
 *  - Reads from its own node (config.chain.watchRpcUrl): on a public chain the free public node, so
 *    that reading every block does not spend the RPC provider's plan. After a few failed polls in a
 *    row it reads from the provider (config.chain.rpcUrl) for a while, then tries its own node again.
 *  - At start-up a short gap is read before the service answers; a long one (the service was stopped
 *    for hours) is read in the background, and the holder list stays as of the last block read until
 *    it is done.
 *
 * Reorganisations are not handled: a block once indexed is assumed final (prototype level).
 */
import { decodeEventLog, getAddress, parseAbiItem } from "viem";
import type { Log, PublicClient } from "viem";
import type { BlockInfo, Hex, Holder } from "../../../shared/types.ts";
import type { App } from "./app.ts";
import { errorMessage } from "./errors.ts";
import { rpcHost, sleep } from "./util.ts";
import { unitsToCents } from "./money.ts";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_BACKOFF_MS = 30_000;

/** A provider saying "slow down", which no smaller range would fix: wait and ask again. */
function isRateLimit(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase();
  return /too many requests|\b429\b|rate limit|rate-limit|compute units|capacity/.test(text);
}

/** Messages providers use when an eth_getLogs range or result is too big. */
function isRangeError(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase();
  return /range|too many results|too many logs|too large|exceed|limit|10000 results|query returned more|block range|response size/.test(text);
}

/** How often the watcher's place is saved while it runs (it is always saved after start-up). */
const SAVE_EVERY_MS = 15_000;
/** Failed polls in a row on the watcher's own node before it reads from the RPC provider instead. */
const FALL_BACK_AFTER_FAILURES = 3;
/** How long it then reads from the provider before trying its own node again. */
const FALL_BACK_FOR_MS = 10 * 60_000;
/** At start-up, a gap of at most this many chunks is read before the service answers. */
const READ_BEFORE_ANSWERING_CHUNKS = 20n;
/** A saved place this far past the node's head is kept: two nodes of one chain can be a few blocks apart. */
const NODE_LAG_TOLERANCE_BLOCKS = 1_000n;

/** A node the watcher reads logs and blocks from. */
interface LogSource {
  /** For log lines (never the full URL, which can carry a key). */
  host: string;
  client: PublicClient;
  /** Largest block range asked for; halved when the node refuses one. */
  chunk: bigint;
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
  /** The watcher's own node first, then the RPC provider when that is a different node. */
  private readonly sources: LogSource[];
  private using = 0;
  private backToOwnNodeAt = 0;
  /** False while the start-up catch-up is still reading; the holder list is then as of `cursor`. */
  private caughtUp = false;
  private catchingUpInBackground = false;
  private syncStart = 0n;
  private syncTarget = 0n;
  private nextReport = 0n;
  /** Highest block number streamed so far: blocks are always streamed in increasing order. */
  private streamedUpTo = 0n;
  private lastHeadStreamedAt = 0;
  /** Blocks holding a reverted transaction of ours (no logs to find them by). */
  private noted = new Set<bigint>();
  private savedCursor = -1n;
  /** Rate-limit answers in a row from the provider. */
  private slowDowns = 0;
  private savedAt = 0;

  constructor(private readonly app: App) {
    const { chain, config } = app;
    this.sources = [{ host: rpcHost(config.chain.watchRpcUrl), client: chain.watchClient, chunk: BigInt(config.chain.watchLogChunkBlocks) }];
    if (chain.watchClient !== chain.client) {
      this.sources.push({ host: rpcHost(config.chain.rpcUrl), client: chain.client, chunk: BigInt(config.chain.logChunkBlocks) });
    }
    app.chain.onReceipt((receipt) => {
      if (receipt.status !== "success") this.noted.add(receipt.blockNumber);
    });
  }

  get latestBlock(): BlockInfo {
    if (!this.latest) throw new Error("Chain watcher has not been started.");
    return this.latest;
  }

  /** For /health: whether the start-up catch-up is done, and the last block read. */
  get status(): { caughtUp: boolean; block: number } {
    return { caughtUp: this.caughtUp, block: Number(this.cursor) };
  }

  private get local(): boolean {
    return this.app.config.chain.isLocalDevnet;
  }

  private get source(): LogSource {
    return this.sources[this.using];
  }

  /** Newest block that has the configured number of confirmations. */
  private async confirmedHead(): Promise<bigint> {
    const head = await this.source.client.getBlockNumber();
    const lag = BigInt(this.app.config.chain.confirmations - 1);
    return head > lag ? head - lag : 0n;
  }

  private get contract(): string {
    return this.app.chain.address.toLowerCase();
  }

  /** Where a previous run got to on this contract, if it saved its place (005_chain_watch.sql). */
  private async loadSaved(): Promise<{ cursor: bigint; balances: Map<string, bigint>; savedAt: string } | null> {
    const { rows } = await this.app.db.query<{ cursor: unknown; balances: unknown; saved_at: unknown }>(
      "SELECT cursor, balances, saved_at FROM chain_watch WHERE contract = $1",
      [this.contract],
    );
    if (!rows[0]) return null;
    const raw = (typeof rows[0].balances === "string" ? JSON.parse(rows[0].balances) : rows[0].balances) as Record<string, string>;
    return {
      cursor: BigInt(String(rows[0].cursor)),
      balances: new Map(Object.entries(raw).map(([address, units]) => [address, BigInt(units)])),
      savedAt: String(rows[0].saved_at),
    };
  }

  /** Saves the cursor and the balances at it, so a restart carries on from here. */
  private async save(): Promise<void> {
    if (this.cursor === this.savedCursor) return;
    const balances = Object.fromEntries([...this.balances].map(([address, units]) => [address, units.toString()]));
    await this.app.db.query(
      `INSERT INTO chain_watch (contract, cursor, balances, saved_at) VALUES ($1, $2, $3::jsonb, clock_timestamp())
       ON CONFLICT (contract) DO UPDATE SET cursor = EXCLUDED.cursor, balances = EXCLUDED.balances, saved_at = EXCLUDED.saved_at`,
      [this.contract, this.cursor.toString(), JSON.stringify(balances)],
    );
    this.savedCursor = this.cursor;
    this.savedAt = Date.now();
  }

  /**
   * Indexes everything up to the confirmed head: from where a previous run saved its place, or from
   * the deployment block on a first run. A short gap is read before this returns. A long one (after
   * the service was stopped for hours, which on Base Sepolia is hundreds of thousands of blocks) is
   * read in the background, because a host's health check gives up on a service that does not answer
   * within minutes. Polling waits for it; the holder list is as of the last block read until it is done.
   */
  async init(): Promise<void> {
    const head = await this.confirmedHead();
    const deployed = BigInt(this.app.config.deployment.deploymentBlock);
    const saved = await this.loadSaved();
    this.cursor = deployed - 1n;
    // A place beyond the head means another chain under the same address (a restarted local devnet),
    // except for the few blocks two nodes of one public chain can be apart.
    const tolerance = this.local ? 0n : NODE_LAG_TOLERANCE_BLOCKS;
    if (saved && saved.cursor >= deployed - 1n && saved.cursor <= head + tolerance) {
      this.balances = saved.balances;
      this.cursor = saved.cursor;
      this.savedCursor = saved.cursor;
      const behind = head > saved.cursor ? head - saved.cursor : 0n;
      this.app.log(`chain watcher: carrying on from block ${saved.cursor} (saved ${saved.savedAt}); ${behind} new block(s) to read`);
    }
    this.syncStart = this.cursor;
    this.syncTarget = head;
    this.streamedUpTo = head;
    this.latest = await this.blockInfo(head);
    const behind = head > this.cursor ? head - this.cursor : 0n;
    this.nextReport = behind > 2_000n ? 10n : 101n;
    if (this.local || behind <= this.source.chunk * READ_BEFORE_ANSWERING_CHUNKS) {
      await this.readUpTo(head);
      return;
    }
    this.catchingUpInBackground = true;
    this.app.log(
      `chain watcher: ${behind} blocks to read from ${this.source.host}, in the background; the service answers meanwhile, with the holder list as of block ${this.cursor} until it is done`,
    );
    this.inFlight = this.readUpTo(head)
      .catch((error) => {
        this.app.warn(`chain watcher: catching up paused at block ${this.cursor} (${errorMessage(error)}); polling carries on from there`);
      })
      .finally(() => {
        this.inFlight = null;
      });
  }

  /** Reads and applies every block after the cursor up to `target`, one chunk at a time. */
  private async readUpTo(target: bigint): Promise<void> {
    while (this.cursor < target) {
      this.cursor = await this.applyRange(this.cursor + 1n, target);
      await this.progressed();
    }
    await this.progressed(true);
  }

  /** After each chunk: saves the place now and then, reports a long catch-up's progress, notes when it is done. */
  private async progressed(saveNow = false): Promise<void> {
    if (saveNow || Date.now() - this.savedAt >= SAVE_EVERY_MS) await this.save();
    if (this.caughtUp) return;
    if (this.cursor >= this.syncTarget) {
      this.caughtUp = true;
      if (this.catchingUpInBackground) this.app.log(`chain watcher: caught up to block ${this.cursor}; the holder list is current`);
      return;
    }
    const total = this.syncTarget - this.syncStart;
    const done = ((this.cursor - this.syncStart) * 100n) / (total || 1n);
    if (done >= this.nextReport) {
      this.app.log(`chain watcher: catching up, ${done}% of ${total} blocks read`);
      this.nextReport = done + 10n;
    }
  }

  start(): void {
    this.timer = setInterval(() => void this.poll(), this.app.config.chain.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async blockInfo(number: bigint): Promise<BlockInfo> {
    const block = await this.source.client.getBlock({ blockNumber: number });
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
      const source = this.source;
      const end = from + source.chunk - 1n < to ? from + source.chunk - 1n : to;
      let logs: Log[];
      try {
        logs = await source.client.getLogs({ address: this.app.chain.address, fromBlock: from, toBlock: end });
        this.slowDowns = 0;
      } catch (error) {
        if (isRateLimit(error) && this.slowDowns < 30) {
          // Too many requests: the same range, a little later. A smaller range would only mean more requests.
          this.slowDowns++;
          await sleep(Math.min(15_000, 500 * 2 ** Math.min(this.slowDowns, 5)));
          continue;
        }
        if (source.chunk > 1n && isRangeError(error)) {
          source.chunk = source.chunk / 2n > 0n ? source.chunk / 2n : 1n;
          this.app.warn(`chain watcher: ${source.host} refused a log range (${errorMessage(error)}); now asking it for ${source.chunk} blocks at a time`);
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
    if (this.using > 0 && Date.now() >= this.backToOwnNodeAt) {
      this.using = 0;
      this.app.log(`chain watcher: reading from ${this.source.host} again`);
    }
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
          for (const n of [...ours].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
            // Blocks from before start-up were never live news; only newer ones are streamed.
            if (n > this.streamedUpTo) this.stream(await this.blockInfo(n));
          }
          this.cursor = end;
          await this.progressed();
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
      await this.progressed();
    } catch (error) {
      this.failures++;
      if (this.using === 0 && this.sources.length > 1 && this.failures >= FALL_BACK_AFTER_FAILURES) {
        this.using = 1;
        this.backToOwnNodeAt = Date.now() + FALL_BACK_FOR_MS;
        this.app.warn(
          `chain watcher: ${this.sources[0].host} failed ${this.failures} times in a row (${errorMessage(error)}); reading from ${this.source.host} for the next ${FALL_BACK_FOR_MS / 60_000} minutes`,
        );
        this.failures = 0;
        this.notBefore = 0;
        return;
      }
      const backoff = Math.min(MAX_BACKOFF_MS, this.app.config.chain.pollMs * 2 ** Math.min(this.failures, 6));
      this.notBefore = Date.now() + backoff;
      if (this.failures === 1 || this.failures % 10 === 0) {
        this.app.warn(`chain watcher: ${errorMessage(error)} (failure ${this.failures}, retrying in ${Math.round(backoff / 1000)}s)`);
      }
    }
  }

  /** Everyone with a non-zero balance, largest first; frozen status is read from the contract. */
  async holders(): Promise<Holder[]> {
    // During a long start-up catch-up the list is as of the last block read; waiting would hold every
    // page for minutes. While the issuer was stopped it minted and burned nothing, so the list is out
    // only by transfers between wallets; mints made during the catch-up show once it is done.
    if (this.caughtUp) await this.catchUp();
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
