import type { Demo } from "../useDemo";
import { addressUrl, blockUrl, explorerName } from "../explorer";
import { Icon } from "./Glyphs";

/**
 * Which chain this is, said loudly: the coin lives on a real public chain and anyone can check it.
 * A pulsing LIVE, the chain's name and what kind of network it is (linking to the coin's contract on
 * the explorer), and the newest block, ticking over as blocks are sealed (linking to that block).
 * On the local devnet it says so, with no links: there is no public explorer to send anyone to.
 */
export function ChainBadge({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { chain, token } = state.config;
  const block = demo.blocks.length ? demo.blocks[demo.blocks.length - 1].number : state.latestBlock.number;
  const live = demo.link === "live";
  const contract = addressUrl(chain, token.address);
  const blockLink = blockUrl(chain, block);
  const explorer = explorerName(chain);

  return (
    <div className={`chain-badge${live ? "" : " offline"}${chain.isLocalDevnet ? " local" : ""}`} role="group" aria-label="The chain">
      <span className="chain-live">
        <i aria-hidden="true" />
        {live ? "Live" : "Reconnecting"}
      </span>
      {contract ? (
        <a className="chain-name" href={contract} target="_blank" rel="noreferrer" data-tip={`The ${token.symbol} contract on ${explorer}`}>
          <b>{chain.name}</b>
          <small>Public test network · chain {chain.id}</small>
        </a>
      ) : (
        <span className="chain-name">
          <b>{chain.isLocalDevnet ? "Local test chain" : chain.name}</b>
          <small>{chain.isLocalDevnet ? "On this computer · nothing public" : `Chain ${chain.id}`}</small>
        </span>
      )}
      {blockLink ? (
        <a className="chain-block" href={blockLink} target="_blank" rel="noreferrer" data-tip={`Open this block on ${explorer}`} data-tip-end="">
          <small>Latest block</small>
          <b key={block}>#{block.toLocaleString("en-SG")}</b>
          <Icon name="link" size={12} />
        </a>
      ) : (
        <span className="chain-block">
          <small>Latest block</small>
          <b key={block}>#{block.toLocaleString("en-SG")}</b>
        </span>
      )}
    </div>
  );
}
