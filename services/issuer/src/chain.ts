/**
 * Chain access: reads, and signed transactions sent through one serial queue per signing key
 * so nonces can never collide. Every write is simulated first (to get the contract's decoded
 * revert reason), then signed locally, broadcast, and awaited until it is mined.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  decodeErrorResult,
  defineChain,
  encodeFunctionData,
  formatEther,
  getAddress,
  http,
  keccak256,
  toHex,
} from "viem";
import type { Abi, PublicClient, TransactionReceipt } from "viem";

/** The part of an ABI error definition needed to label its arguments. */
type AbiError = { inputs?: readonly { name?: string }[] };
import type { LocalAccount } from "viem/accounts";
import type { KeyHealth } from "../../../shared/api-v1.ts";
import type { Hex, RoleAddresses, TokenStats } from "../../../shared/types.ts";
import type { IssuerConfig } from "./config.ts";
import { ContractRevertError, errorMessage } from "./errors.ts";
import { ROLE_NAMES, loadRoleAccounts } from "./keys.ts";
import type { RoleName } from "./keys.ts";
import { unitsToCents } from "./money.ts";
import { SerialQueue, sleep } from "./util.ts";

export interface SendOptions {
  /** Called with the transaction hash after signing and before broadcasting, so the hash can be persisted first. */
  onSigned?: (hash: Hex) => Promise<void>;
  /** Called once the node has accepted the transaction. */
  onBroadcast?: (hash: Hex) => Promise<void>;
  /** Fixed gas limit. Required together with `expectRevert`, because a reverting call cannot be estimated. */
  gas?: bigint;
  /** Broadcast without simulating and return the receipt even though it reverted. */
  expectRevert?: boolean;
  /** The mint request or redemption this transaction belongs to (for the flow tracker's block stream). */
  flowId?: string | null;
}

/** Remembered tx hash -> flow id, so a block can be matched to the flows whose transactions it holds. */
const FLOW_TX_MEMORY = 5_000;

const ACCESS_ROLES: Partial<Record<RoleName, Hex>> = {
  admin: `0x${"00".repeat(32)}`,
  masterMinter: keccak256(toHex("MASTER_MINTER_ROLE")),
  pauser: keccak256(toHex("PAUSER_ROLE")),
  compliance: keccak256(toHex("COMPLIANCE_ROLE")),
  attestor: keccak256(toHex("ATTESTOR_ROLE")),
};

export class Chain {
  readonly client: PublicClient;
  /** Where the chain watcher reads blocks and logs (config.chain.watchRpcUrl); `client` itself when that is the same node. */
  readonly watchClient: PublicClient;
  readonly abi: Abi;
  readonly address: Hex;
  readonly roles: RoleAddresses;
  readonly usingDevKeys: boolean;
  private readonly accounts: Record<RoleName, LocalAccount>;
  private readonly queues: Record<RoleName, SerialQueue>;
  private readonly chainId: number;
  private readonly flowTxs = new Map<string, string>();
  private readonly receiptListeners = new Set<(receipt: TransactionReceipt) => void>();

  constructor(private readonly config: IssuerConfig) {
    this.chainId = config.chain.id;
    this.abi = config.deployment.abi;
    this.address = getAddress(config.deployment.address);

    const chain = defineChain({
      id: config.chain.id,
      name: config.chain.name,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [config.chain.rpcUrl] } },
    });
    this.client = createPublicClient({
      chain,
      // Public RPCs rate-limit and drop requests now and then; viem retries with exponential backoff.
      transport: http(config.chain.rpcUrl, { timeout: 20_000, retryCount: config.chain.isLocalDevnet ? 2 : 5, retryDelay: 300 }),
      pollingInterval: config.chain.pollMs,
    }) as PublicClient;
    // The watcher's own node. Few retries here: the watcher backs off by itself and falls back to `client`.
    this.watchClient =
      config.chain.watchRpcUrl === config.chain.rpcUrl
        ? this.client
        : (createPublicClient({
            chain,
            transport: http(config.chain.watchRpcUrl, { timeout: 20_000, retryCount: 2, retryDelay: 500 }),
            pollingInterval: config.chain.pollMs,
          }) as PublicClient);

    // Throws when dev keys would be used off the local chain.
    const { accounts, usingDevKeys } = loadRoleAccounts(config.chain.id);
    this.accounts = accounts;
    this.usingDevKeys = usingDevKeys;
    this.roles = Object.fromEntries(ROLE_NAMES.map((r) => [r, accounts[r].address])) as unknown as RoleAddresses;
    this.queues = Object.fromEntries(ROLE_NAMES.map((r) => [r, new SerialQueue()])) as Record<RoleName, SerialQueue>;
  }

  /** Refuses to continue unless the node, the deployment and the keys all agree with each other. */
  async verify(): Promise<void> {
    const reported = await this.client.getChainId();
    if (reported !== this.chainId) {
      throw new Error(
        `The RPC at ${this.config.chain.rpcUrl} is chain ${reported}, but this service is configured for chain ${this.chainId}. Refusing to start.`,
      );
    }
    const code = await this.client.getCode({ address: this.address });
    if (!code || code === "0x") {
      throw new Error(`No contract code at ${this.address} on chain ${this.chainId}. Is the deployment file stale?`);
    }
    for (const role of ROLE_NAMES) {
      const expected = this.config.deployment.roles[role];
      if (getAddress(expected) !== getAddress(this.roles[role])) {
        throw new Error(`Key for role "${role}" is ${this.roles[role]}, but the deployment was made for ${expected}.`);
      }
      const accessRole = ACCESS_ROLES[role];
      const ok = accessRole
        ? await this.read<boolean>("hasRole", [accessRole, this.roles[role]])
        : await this.read<boolean>("isMinter", [this.roles[role]]);
      if (!ok) throw new Error(`On-chain check failed: ${this.roles[role]} does not hold the "${role}" duty on ${this.address}.`);
    }
    const decimals = await this.read<number>("decimals");
    if (Number(decimals) !== 6) throw new Error(`Token has ${decimals} decimals; this service assumes 6.`);
  }

  /* ───────────── Reads ───────────── */

  read<T>(functionName: string, args: readonly unknown[] = [], blockNumber?: bigint): Promise<T> {
    return this.client.readContract({
      address: this.address,
      abi: this.abi,
      functionName,
      args,
      ...(blockNumber !== undefined ? { blockNumber } : {}),
    }) as Promise<T>;
  }

  totalSupply(blockNumber?: bigint): Promise<bigint> {
    return this.read<bigint>("totalSupply", [], blockNumber);
  }

  balanceOf(account: Hex, blockNumber?: bigint): Promise<bigint> {
    return this.read<bigint>("balanceOf", [account], blockNumber);
  }

  isFrozen(account: Hex): Promise<boolean> {
    return this.read<boolean>("isFrozen", [account]);
  }

  minterAllowance(blockNumber?: bigint): Promise<bigint> {
    return this.read<bigint>("minterAllowance", [this.roles.minter], blockNumber);
  }

  /** All token figures read at one and the same block. */
  async tokenStats(atBlock?: bigint): Promise<TokenStats & { blockNumber: number }> {
    const blockNumber = atBlock ?? (await this.client.getBlockNumber());
    const [supply, reserves, attestedAt, allowance, paused] = await Promise.all([
      this.totalSupply(blockNumber),
      this.read<bigint>("attestedReserves", [], blockNumber),
      this.read<bigint>("attestedAt", [], blockNumber),
      this.minterAllowance(blockNumber),
      this.read<boolean>("paused", [], blockNumber),
    ]);
    return {
      totalSupplyCents: unitsToCents(supply),
      attestedReservesCents: unitsToCents(reserves),
      attestedAt: attestedAt === 0n ? null : new Date(Number(attestedAt) * 1000).toISOString(),
      minterAllowanceCents: unitsToCents(allowance),
      paused,
      blockNumber: Number(blockNumber),
    };
  }

  /** Gas balance of every signing key. On a public chain someone has to keep these topped up. */
  async keyHealth(): Promise<KeyHealth[]> {
    return Promise.all(
      ROLE_NAMES.map(async (role) => {
        const address = this.roles[role];
        const balance = await this.client.getBalance({ address });
        const [whole, fraction = ""] = formatEther(balance).split(".");
        return {
          role,
          address,
          balanceWei: balance.toString(),
          balanceEth: `${whole}.${fraction.padEnd(6, "0").slice(0, 6)}`,
          low: !this.config.chain.isLocalDevnet && balance < this.config.chain.lowGasWei,
        };
      }),
    );
  }

  /* ───────────── Flow transactions ───────────── */

  /** The flow a transaction hash was sent for, if this process sent it. */
  flowOfTx(hash: string): string | null {
    return this.flowTxs.get(hash.toLowerCase()) ?? null;
  }

  rememberFlowTx(hash: Hex, flowId: string): void {
    this.flowTxs.set(hash.toLowerCase(), flowId);
    if (this.flowTxs.size > FLOW_TX_MEMORY) {
      const oldest = this.flowTxs.keys().next().value;
      if (oldest !== undefined) this.flowTxs.delete(oldest);
    }
  }

  /** Called with every receipt of a transaction this process sent (including reverted ones). */
  onReceipt(listener: (receipt: TransactionReceipt) => void): () => void {
    this.receiptListeners.add(listener);
    return () => this.receiptListeners.delete(listener);
  }

  /* ───────────── Revert decoding ───────────── */

  /** "ErrorName(arg=value, …)" from a viem error, using the contract's own ABI. Null if it is not a revert. */
  revertReason(error: unknown): string | null {
    if (!(error instanceof BaseError)) return null;
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (!(revert instanceof ContractFunctionRevertedError)) return null;

    let name = revert.data?.errorName;
    let args = revert.data?.args as readonly unknown[] | undefined;
    let inputs = (revert.data?.abiItem as AbiError | undefined)?.inputs;
    if (!name && revert.raw && revert.raw !== "0x") {
      try {
        const decoded = decodeErrorResult({ abi: this.abi, data: revert.raw });
        name = decoded.errorName;
        args = decoded.args as readonly unknown[] | undefined;
        inputs = (decoded.abiItem as AbiError | undefined)?.inputs;
      } catch {
        return `unrecognised revert data ${revert.raw}`;
      }
    }
    if (!name) return revert.reason ?? revert.shortMessage;
    // Error(string) / Panic(uint256): the message itself is the reason.
    if ((name === "Error" || name === "Panic") && args?.length) return `${name}: ${String(args[0])}`;
    const rendered = (args ?? []).map((value, i) => {
      const label = inputs?.[i]?.name;
      return label ? `${label}=${String(value)}` : String(value);
    });
    return `${name}(${rendered.join(", ")})`;
  }

  /** Dry-runs a call as `role`. Throws ContractRevertError with the decoded reason if the contract refuses. */
  async simulate(role: RoleName, functionName: string, args: readonly unknown[], blockNumber?: bigint): Promise<void> {
    try {
      await this.client.simulateContract({
        account: this.accounts[role].address,
        address: this.address,
        abi: this.abi,
        functionName,
        args,
        ...(blockNumber !== undefined ? { blockNumber } : {}),
      });
    } catch (error) {
      const reason = this.revertReason(error);
      if (reason !== null) throw new ContractRevertError(reason, functionName);
      throw error;
    }
  }

  /* ───────────── Writes ───────────── */

  /**
   * Sends one transaction from the key of `role` and waits until it is mined.
   * Everything from nonce selection to the receipt happens inside that key's serial queue.
   */
  send(role: RoleName, functionName: string, args: readonly unknown[], options: SendOptions = {}): Promise<TransactionReceipt> {
    return this.queues[role].run(() => this.sendUnqueued(role, functionName, args, options));
  }

  /**
   * Runs `task` while holding the serial queues of all the given keys, so none of them can send
   * anything else in the meantime. Queues are always taken in the same order. Inside `task`,
   * use `sendUnqueued` for those keys.
   */
  exclusive<T>(roles: RoleName[], task: () => Promise<T>): Promise<T> {
    const ordered = ROLE_NAMES.filter((r) => roles.includes(r));
    const enter = (i: number): Promise<T> =>
      i === ordered.length ? task() : this.queues[ordered[i]].run(() => enter(i + 1));
    return enter(0);
  }

  /** `send` without queueing. Only for callers that already hold this key's queue through `exclusive`. */
  async sendUnqueued(
    role: RoleName,
    functionName: string,
    args: readonly unknown[],
    options: SendOptions = {},
  ): Promise<TransactionReceipt> {
    {
      const account = this.accounts[role];
      const data = encodeFunctionData({ abi: this.abi, functionName, args });

      let gas: bigint;
      if (options.expectRevert) {
        if (options.gas === undefined) throw new Error("expectRevert needs an explicit gas limit.");
        gas = options.gas;
      } else {
        await this.simulate(role, functionName, args);
        const estimate = await this.client.estimateGas({ account: account.address, to: this.address, data });
        gas = options.gas ?? (estimate * 13n) / 10n + 10_000n;
      }

      const nonce = await this.client.getTransactionCount({ address: account.address, blockTag: "pending" });
      const serialized = await account.signTransaction({
        chainId: this.chainId,
        to: this.address,
        data,
        gas,
        nonce,
        value: 0n,
        ...(await this.fees()),
      });
      const hash = keccak256(serialized);

      if (options.flowId) this.rememberFlowTx(hash, options.flowId);
      await options.onSigned?.(hash);
      await this.broadcast(serialized, hash);
      await options.onBroadcast?.(hash);

      const receipt = await this.waitForReceipt(hash);
      for (const listener of this.receiptListeners) listener(receipt);
      if (receipt.status !== "success" && !options.expectRevert) {
        throw new ContractRevertError(await this.reasonForMinedRevert(role, functionName, args, receipt), functionName, hash);
      }
      return receipt;
    }
  }

  /**
   * Broadcasts a signed transaction. viem never retries eth_sendRawTransaction on its own (to avoid
   * double sends), but the same signed bytes always have the same hash, so sending them again is
   * safe: a transient failure (rate limit, timeout, provider hiccup) is retried with backoff, and a
   * transaction the node turns out to have accepted anyway counts as sent.
   */
  private async broadcast(serialized: Hex, hash: Hex): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.client.sendRawTransaction({ serializedTransaction: serialized });
        return;
      } catch (error) {
        if (await this.isKnown(hash).catch(() => false)) return;
        const text = errorMessage(error).toLowerCase();
        const status = (error as { status?: number }).status;
        const transient =
          (status !== undefined && (status === 429 || status >= 500)) ||
          /429|rate|limit|too many|timeout|timed out|temporar|unavailable|econn|socket|fetch failed|network/.test(text);
        if (!transient || attempt >= 6) throw error;
        await sleep(Math.min(8_000, 400 * 2 ** (attempt - 1)));
      }
    }
  }

  private async fees(): Promise<
    { type: "eip1559"; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { type: "legacy"; gasPrice: bigint }
  > {
    try {
      const { maxFeePerGas, maxPriorityFeePerGas } = await this.client.estimateFeesPerGas();
      if (maxFeePerGas !== undefined && maxPriorityFeePerGas !== undefined) {
        return { type: "eip1559", maxFeePerGas, maxPriorityFeePerGas };
      }
    } catch {
      // chain without EIP-1559: fall through to a legacy gas price
    }
    return { type: "legacy", gasPrice: await this.client.getGasPrice() };
  }

  /**
   * Waits until the transaction is mined and `confirmations` blocks deep (counting its own block).
   * A step that sent it counts as done only after that.
   */
  waitForReceipt(hash: Hex): Promise<TransactionReceipt> {
    return this.client.waitForTransactionReceipt({
      hash,
      confirmations: this.config.chain.confirmations,
      pollingInterval: Math.min(this.config.chain.pollMs, 1000),
      timeout: this.config.chain.receiptTimeoutMs,
    });
  }

  /** Receipt of a transaction that may or may not exist. */
  async findReceipt(hash: Hex): Promise<TransactionReceipt | null> {
    try {
      return await this.client.getTransactionReceipt({ hash });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    }
  }

  /** True when the node knows the transaction (mined or still pending). */
  async isKnown(hash: Hex): Promise<boolean> {
    try {
      await this.client.getTransaction({ hash });
      return true;
    } catch (error) {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    }
  }

  /**
   * Resumes a step whose transaction hash was persisted before a restart:
   * returns its receipt if the transaction exists, or null if it was never broadcast.
   */
  async resumeTransaction(hash: Hex | null, functionName: string, flowId?: string): Promise<TransactionReceipt | null> {
    if (!hash) return null;
    if (flowId) this.rememberFlowTx(hash, flowId);
    const found = await this.findReceipt(hash);
    if (!found && !(await this.isKnown(hash))) return null;
    // Mined or pending: either way, wait until it has the configured number of confirmations.
    const receipt = await this.waitForReceipt(hash);
    if (receipt.status !== "success") {
      throw new ContractRevertError("the transaction was mined but reverted", functionName, hash);
    }
    return receipt;
  }

  /** Best effort: replays a reverted transaction against the state just before its block to name the reason. */
  private async reasonForMinedRevert(
    role: RoleName,
    functionName: string,
    args: readonly unknown[],
    receipt: TransactionReceipt,
  ): Promise<string> {
    for (const blockNumber of [receipt.blockNumber - 1n, receipt.blockNumber]) {
      try {
        await this.simulate(role, functionName, args, blockNumber);
      } catch (error) {
        if (error instanceof ContractRevertError) return error.reason;
      }
    }
    return "the transaction was mined but reverted (the reason could not be recovered)";
  }
}
