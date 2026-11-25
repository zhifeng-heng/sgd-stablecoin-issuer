import type { ChainInfo } from "../../shared/types";

/*
 * Links to the chain's public explorer (Basescan on Base Sepolia), so anyone can check a step for
 * themselves. Null on a chain without one, such as the local devnet: callers then show plain text.
 */

export const txUrl = (chain: ChainInfo, hash: string): string | null => (chain.explorerTxUrl ? `${chain.explorerTxUrl}${hash}` : null);

export const addressUrl = (chain: ChainInfo, address: string): string | null =>
  chain.explorerAddressUrl ? `${chain.explorerAddressUrl}${address}` : null;

/** Explorers put blocks beside transactions: …/tx/<hash> and …/block/<number>. */
export const blockUrl = (chain: ChainInfo, block: number): string | null =>
  chain.explorerTxUrl ? `${chain.explorerTxUrl.replace(/\/tx\/?$/, "/block/")}${block}` : null;

/** The explorer's own name, for link text: "Basescan" from sepolia.basescan.org. */
export function explorerName(chain: ChainInfo): string {
  const url = chain.explorerTxUrl ?? chain.explorerAddressUrl;
  if (!url) return "the explorer";
  try {
    const host = new URL(url).hostname.split(".");
    const name = host.length >= 2 ? host[host.length - 2] : host[0];
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    return "the explorer";
  }
}
