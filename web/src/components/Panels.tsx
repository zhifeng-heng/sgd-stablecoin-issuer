import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, animate, motion } from "framer-motion";
import type { Demo } from "../useDemo";
import { describe, txLabels } from "../copy";
import { amount, cadence, clock, sgd, short } from "../format";
import { readSupplyCents } from "../wallet";
import { blockUrl, explorerName } from "../explorer";
import { TxLink } from "./TxLink";
import { Icon } from "./Glyphs";

/** Counts from the old figure to the new one whenever the real figure changes. */
export function Counter({ cents }: { cents: number }) {
  const [shown, setShown] = useState(cents);
  const previous = useRef(cents);
  useEffect(() => {
    const controls = animate(previous.current, cents, {
      duration: 0.9,
      ease: "easeOut",
      onUpdate: (v) => setShown(Math.round(v)),
    });
    previous.current = cents;
    return () => controls.stop();
  }, [cents]);
  return <>{amount(shown)}</>;
}

/* ───────────────────────── One-for-one balance ───────────────────────── */

export function Balance({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { config, recon, token } = state;
  const cash = state.bank.trustBalanceCents;
  const coins = token.totalSupplyCents;
  const gap = cash - coins;
  const heaviest = Math.max(cash, coins, 1);
  // Positive gap: more cash than coins, so the cash side dips. Never the other way if the rules hold.
  const tilt = -Math.max(-1, Math.min(1, gap / heaviest)) * 7;

  // A second opinion: this browser asks the chain itself, without going through the issuer's server.
  const latestBlock = demo.blocks.length ? demo.blocks[demo.blocks.length - 1].number : 0;
  const [ownReading, setOwnReading] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    readSupplyCents(config)
      .then((v) => !cancelled && setOwnReading(v))
      .catch(() => !cancelled && setOwnReading(null));
    return () => {
      cancelled = true;
    };
  }, [config, latestBlock]);

  const status =
    recon.status !== "balanced"
      ? { tone: "warn", text: `Mismatch found: ${recon.note}` }
      : gap === 0
        ? { tone: "ok", text: `Fully backed. Bank, books and blockchain agree as of block ${recon.blockNumber}.` }
        : { tone: "info", text: `${sgd(Math.abs(gap))} of cash is in transit and accounted for. Coins never exceed cash.` };

  return (
    <section className="balance" aria-label="Cash against coins">
      <div className="bal-side cash">
        <span className="bal-label">Cash in the trust account · {config.bank.name}</span>
        <span className="bal-figure">
          <small>S$</small>
          <Counter cents={cash} />
        </span>
        <span className="bal-sub">
          <em className="agree">as reported by the bank's own API</em>
        </span>
      </div>

      <div className="bal-mid">
        <div className="beam-wrap" aria-hidden="true">
          <motion.div className="beam" animate={{ rotate: tilt }} transition={{ type: "spring", stiffness: 60, damping: 18 }}>
            <i className="pan cash" />
            <i className="pan coin" />
          </motion.div>
          <div className="fulcrum" />
        </div>
        <span className="ratio">1 : 1</span>
      </div>

      <div className="bal-side coin">
        <span className="bal-label">
          {config.token.symbol} in existence · {config.chain.name}
        </span>
        <span className="bal-figure">
          <Counter cents={coins} />
          <small>{config.token.symbol}</small>
        </span>
        <span className="bal-sub">
          {ownReading !== null && (
            <em className={ownReading === coins ? "agree" : "differ"}>
              {ownReading === coins ? "confirmed by this browser's own chain read" : `this browser reads ${amount(ownReading)}`}
            </em>
          )}
        </span>
      </div>

      <div className="bal-foot">
        <p className={`bal-status tone-${status.tone}`} role="status">
          <Icon name={status.tone === "warn" ? "stop" : "scale"} size={16} />
          {status.text}
        </p>
        <dl className="bal-facts">
          <div>
            <dt>Proof of cash on-chain</dt>
            <dd>{sgd(token.attestedReservesCents)}</dd>
          </div>
          <div>
            <dt>In transit</dt>
            <dd>{sgd(recon.pendingMintCents + recon.pendingPayoutCents)}</dd>
          </div>
          <div>
            <dt>Minting limit left</dt>
            <dd>{sgd(token.minterAllowanceCents)}</dd>
          </div>
        </dl>
      </div>
    </section>
  );
}

/* ───────────────────────── Live feed ───────────────────────── */

export function Feed({ demo, limit }: { demo: Demo; limit?: number }) {
  const state = demo.state!;
  const [technical, setTechnical] = useState(false);
  const [all, setAll] = useState(false);
  const explorer = state.config.chain.explorerTxUrl;
  // Newest first. A webhook retried many times shows once, at its latest attempt.
  const items = useMemo(() => {
    const seen = new Set<string>();
    return [...demo.events]
      .reverse()
      .filter((e) => {
        if (e.type !== "webhook.delivered" && e.type !== "webhook.failed") return true;
        if (seen.has(e.data.delivery.id)) return false;
        seen.add(e.data.delivery.id);
        return true;
      })
      .slice(0, 80);
  }, [demo.events]);
  const shown = limit && !all ? items.slice(0, limit) : items;

  return (
    <section className="feed" aria-label="What just happened">
      <header className="section-head row">
        <div>
          <h2>What just happened</h2>
          <p>Written from the system's own event log, newest first.</p>
        </div>
        <label className="switch">
          <input id="feed-technical" type="checkbox" checked={technical} onChange={(e) => setTechnical(e.target.checked)} />
          <span>Under the hood</span>
        </label>
      </header>

      {items.length === 0 ? (
        <p className="empty">Nothing yet. Every step the system takes will be listed here as it happens.</p>
      ) : (
        <ol className="feed-list">
          <AnimatePresence initial={false}>
            {shown.map((event) => {
              const line = describe(event, state);
              return (
                <motion.li
                  key={event.seq}
                  layout="position"
                  className={`feed-item tone-${line.tone}`}
                  initial={{ opacity: 0, x: 18 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.3 }}
                >
                  <span className="feed-icon">
                    <Icon name={line.icon} size={16} />
                  </span>
                  <div className="feed-body">
                    <p>
                      {line.plain}
                      {/* The step on the public chain, one click away, for anyone who wants to check it. */}
                      {line.txHash && !technical && explorer && (
                        <>
                          {" "}
                          <TxLink hash={line.txHash} chain={state.config.chain}>
                            View on {explorerName(state.config.chain)}
                          </TxLink>
                        </>
                      )}
                    </p>
                    {technical && (
                      <ul className="feed-tech">
                        <li>
                          #{event.seq} {event.type}
                        </li>
                        {line.tech.map((t) => (
                          <li key={t}>{t}</li>
                        ))}
                        {line.txHash && (
                          <li>
                            tx{" "}
                            {explorer ? (
                              <a href={`${explorer}${line.txHash}`} target="_blank" rel="noreferrer">
                                {line.txHash}
                              </a>
                            ) : (
                              line.txHash
                            )}
                          </li>
                        )}
                      </ul>
                    )}
                  </div>
                  <time dateTime={event.at}>{clock(event.at)}</time>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ol>
      )}
      {limit !== undefined && items.length > limit && (
        <button type="button" className="btn ghost small feed-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show the latest only" : `Show all ${items.length}`}
        </button>
      )}
    </section>
  );
}

/* ───────────────────────── Block strip ───────────────────────── */

type StripItem = { kind: "block"; block: Demo["blocks"][number] } | { kind: "gap"; from: number; count: number };

/**
 * Up to twelve tiles: every recent block that holds one of our transactions, then the newest blocks to fill.
 * On a fast chain the stream is sampled, so tiles that are not consecutive get a gap marker between them.
 */
function stripItems(demo: Demo, labels: Map<string, unknown>, max = 12): StripItem[] {
  const isOurs = (b: Demo["blocks"][number]) =>
    b.txHashes.some((h) => labels.has(h.toLowerCase()) || demo.ourTx.has(h.toLowerCase()));
  const ours = demo.blocks.filter(isOurs).slice(-Math.ceil(max / 2));
  const chosen = new Map<number, Demo["blocks"][number]>(ours.map((b) => [b.number, b]));
  for (let i = demo.blocks.length - 1; i >= 0 && chosen.size < max; i--) chosen.set(demo.blocks[i].number, demo.blocks[i]);
  const sorted = [...chosen.values()].sort((a, b) => a.number - b.number);
  const items: StripItem[] = [];
  sorted.forEach((block, i) => {
    const prev = sorted[i - 1];
    if (prev && block.number - prev.number > 1) items.push({ kind: "gap", from: prev.number + 1, count: block.number - prev.number - 1 });
    items.push({ kind: "block", block });
  });
  return items;
}

export function Blocks({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { chain } = state.config;
  const labels = useMemo(() => txLabels(demo.events), [demo.events]);
  const items = stripItems(demo, labels);
  const sampled = !chain.isLocalDevnet && chain.blockTimeSeconds < 2;

  return (
    <section className="blocks" aria-label="Live blocks">
      <header className="section-head">
        <h2>The public record</h2>
        <p>
          {chain.name} seals {cadence(chain.blockTimeSeconds)}.{" "}
          {sampled
            ? "That is too fast to show every block, so this strip keeps every block holding one of our transactions, plus a sample of the rest."
            : "Our transactions are tagged as they land."}{" "}
          {blockUrl(chain, 0) ? "Each block opens on the public explorer; ours are coloured." : ""}
        </p>
      </header>
      <ol className="block-strip">
        <AnimatePresence initial={false}>
          {items.map((item) => {
            if (item.kind === "gap") {
              return (
                <motion.li
                  key={`gap-${item.from}`}
                  layout
                  className="block-gap"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  title={`${item.count.toLocaleString("en-SG")} blocks not shown`}
                >
                  <span aria-hidden="true">···</span>
                  <span>{item.count.toLocaleString("en-SG")}</span>
                </motion.li>
              );
            }
            const block = item.block;
            const tagged = block.txHashes
              .map((h) => labels.get(h.toLowerCase()))
              .filter((x): x is NonNullable<typeof x> => Boolean(x));
            const ours = tagged.length > 0 || block.txHashes.some((h) => demo.ourTx.has(h.toLowerCase()));
            const url = blockUrl(chain, block.number);
            const body = (
              <>
                <span className="block-no">#{block.number.toLocaleString("en-SG")}</span>
                <span className="block-hash">{short(block.hash, 3)}</span>
                <span className="block-tx">{block.txCount === 0 ? "empty" : `${block.txCount} tx${ours ? ", ours in it" : ""}`}</span>
                {tagged.map((o, i) => (
                  <span key={i} className={`block-tag tone-${o.tone}`}>
                    {o.label}
                  </span>
                ))}
              </>
            );
            return (
              <motion.li
                key={block.number}
                layout
                className={`block${ours ? " ours" : ""}${url ? " linked" : ""}`}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
              >
                {/* Every block opens on the explorer, where its transactions, ours among them, can be read. */}
                {url ? (
                  <a href={url} target="_blank" rel="noreferrer" title={`Block ${block.number.toLocaleString("en-SG")} on ${explorerName(chain)}: ${block.hash}`}>
                    {body}
                  </a>
                ) : (
                  <span title={block.hash}>{body}</span>
                )}
              </motion.li>
            );
          })}
        </AnimatePresence>
        <li className="block pending" aria-label="Next block is being sealed">
          <span className="block-no">next</span>
          <span className="block-tx">sealing</span>
        </li>
      </ol>
    </section>
  );
}
