import { createPublicClient, http, parseAbi, parseSignature, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { ChainInfo, Hex, PermitSignature, TokenInfo } from "../../shared/types";

/**
 * A self-custody wallet that lives in this browser. The private key is generated here and
 * never sent to any server. It signs the customer's redemption permit (EIP-2612), which is
 * a real signature the contract verifies on-chain.
 */
export interface Identity {
  privateKey: Hex | null; // null when we onboarded someone else's address (e.g. a listed wallet)
  bankAccountId: string;
  accountSecret: string;
}

/** What a chain read or a permit needs. Both AppConfig (staff) and PublicConfig (partners) carry it. */
export interface ChainContext {
  token: TokenInfo;
  chain: Pick<ChainInfo, "id" | "rpcUrl">;
}

const STORE_KEY = "vanda.demo.identities.v1";

export function loadIdentities(): Record<string, Identity> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Record<string, Identity>;
  } catch {
    return {};
  }
}

export function saveIdentity(address: Hex, identity: Identity): Record<string, Identity> {
  const all = { ...loadIdentities(), [address.toLowerCase()]: identity };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    /* storage blocked: the identity lasts for this page load only */
  }
  return all;
}

export function createWallet(): { privateKey: Hex; address: Hex } {
  const privateKey = generatePrivateKey();
  return { privateKey, address: privateKeyToAccount(privateKey).address };
}

/* ───────────── Test wallets made in the developer portal, per partner ───────────── */

export interface BrowserWallet {
  address: Hex;
  privateKey: Hex;
  createdAt: string;
}

const PORTAL_KEY = "vanda.portal.wallets.v1";
const memoryWallets: Record<string, BrowserWallet[]> = {};

export function loadBrowserWallets(partnerId: string): BrowserWallet[] {
  try {
    const all = JSON.parse(localStorage.getItem(PORTAL_KEY) ?? "{}") as Record<string, BrowserWallet[]>;
    return all[partnerId] ?? memoryWallets[partnerId] ?? [];
  } catch {
    return memoryWallets[partnerId] ?? [];
  }
}

export function saveBrowserWallet(partnerId: string, wallet: BrowserWallet): BrowserWallet[] {
  const list = [...loadBrowserWallets(partnerId).filter((w) => w.address !== wallet.address), wallet];
  memoryWallets[partnerId] = list;
  try {
    const all = JSON.parse(localStorage.getItem(PORTAL_KEY) ?? "{}") as Record<string, BrowserWallet[]>;
    all[partnerId] = list;
    localStorage.setItem(PORTAL_KEY, JSON.stringify(all));
  } catch {
    /* storage blocked: kept in memory for this page load */
  }
  return list;
}

/* ───────────── Direct chain reads ───────────── */

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function nonces(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function attestedReserves() view returns (uint256)",
]);

let cached: { url: string; client: PublicClient } | null = null;

/** Reads go straight from this browser to the blockchain node, not through the issuer's server. */
export function chainClient(ctx: ChainContext): PublicClient {
  if (!cached || cached.url !== ctx.chain.rpcUrl) {
    cached = { url: ctx.chain.rpcUrl, client: createPublicClient({ transport: http(ctx.chain.rpcUrl) }) };
  }
  return cached.client;
}

const unitsPerCent = (decimals: number) => 10n ** BigInt(decimals - 2);
export const centsToUnits = (cents: number, decimals: number) => BigInt(cents) * unitsPerCent(decimals);
export const unitsToCents = (units: bigint, decimals: number) => Number(units / unitsPerCent(decimals));

export async function readBalanceCents(ctx: ChainContext, address: Hex): Promise<number> {
  const units = await chainClient(ctx).readContract({
    address: ctx.token.address,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [address],
  });
  return unitsToCents(units, ctx.token.decimals);
}

export async function readSupplyCents(ctx: ChainContext): Promise<number> {
  const units = await chainClient(ctx).readContract({
    address: ctx.token.address,
    abi: tokenAbi,
    functionName: "totalSupply",
  });
  return unitsToCents(units, ctx.token.decimals);
}

/** The cash the issuer has proven on-chain, read by this browser straight from the contract. */
export async function readReservesCents(ctx: ChainContext): Promise<number> {
  const units = await chainClient(ctx).readContract({
    address: ctx.token.address,
    abi: tokenAbi,
    functionName: "attestedReserves",
  });
  return unitsToCents(units, ctx.token.decimals);
}

/**
 * Signs "the issuer may take `amountCents` of my tokens until `deadline`" in the customer's wallet.
 * EIP-712 domain: name = token name, version "1", chainId, verifyingContract = token address.
 * Spender: the issuer's minter key (AppConfig.roles.minter = PublicConfig.permitSpender).
 */
export async function signRedemptionPermit(
  ctx: ChainContext,
  spender: Hex,
  privateKey: Hex,
  amountCents: number,
): Promise<PermitSignature> {
  const account = privateKeyToAccount(privateKey);
  const nonce = await chainClient(ctx).readContract({
    address: ctx.token.address,
    abi: tokenAbi,
    functionName: "nonces",
    args: [account.address],
  });
  const deadline = Math.floor(Date.now() / 1000) + 30 * 60;
  const signature = await account.signTypedData({
    domain: {
      name: ctx.token.name,
      version: "1",
      chainId: ctx.chain.id,
      verifyingContract: ctx.token.address,
    },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message: {
      owner: account.address,
      spender,
      value: centsToUnits(amountCents, ctx.token.decimals),
      nonce,
      deadline: BigInt(deadline),
    },
  });
  const parts = parseSignature(signature);
  const v = parts.v !== undefined ? Number(parts.v) : parts.yParity + 27;
  return { deadline, v, r: parts.r, s: parts.s };
}
