import type { ReactNode } from "react";
import type { ChainInfo } from "../../../shared/types";
import { addressUrl, txUrl } from "../explorer";
import { short } from "../format";
import { usePublicConfig } from "../useFlow";
import { Icon } from "./Glyphs";

/**
 * A transaction (or, with `address`, a wallet) as a link to the chain's public explorer, so anyone
 * can check it for themselves. Shortened, with the whole value on hover. Plain text on a chain with
 * no explorer, such as the local devnet. `children` replaces the shortened hash as the link text.
 */
export function TxLink({ hash, address = false, chain, children }: { hash: string; address?: boolean; chain?: ChainInfo; children?: ReactNode }) {
  const fromConfig = usePublicConfig().config?.chain;
  const on = chain ?? fromConfig;
  const url = on ? (address ? addressUrl(on, hash) : txUrl(on, hash)) : null;
  const text = children ?? short(hash, address ? 4 : 5);
  if (!url) {
    return (
      <span className={children ? undefined : "mono"} title={hash}>
        {text}
      </span>
    );
  }
  return (
    <a className={`tx-link${children ? " worded" : ""}`} href={url} target="_blank" rel="noreferrer" title={hash}>
      {text}
      <Icon name="link" size={12} />
    </a>
  );
}
