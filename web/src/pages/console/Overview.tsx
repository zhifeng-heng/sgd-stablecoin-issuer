import { useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { Demo } from "../../useDemo";
import { amount, clock, sgd } from "../../format";
import { Link } from "../../router";
import { oneStop } from "../../copy";
import { Books } from "../../components/Books";
import { SanctionsListLink } from "../../components/SanctionsList";
import { ChainBadge } from "../../components/ChainBadge";
import { Icon, type GlyphName } from "../../components/Glyphs";
import { Balance, Blocks, Feed } from "../../components/Panels";
import { Stage } from "../../components/Stage";

const AREA_LABEL = { bank: "Money", chain: "Blockchain", identity: "Identity", keys: "Keys" } as const;

/** Whether the live feed is connected, the newest block, and what in this sandbox is a stand-in. */
function LiveBar({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { config } = state;
  const [open, setOpen] = useState(false);

  return (
    <header className="top slim">
      <ChainBadge demo={demo} />
      <button className="btn ghost small" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="eye" size={15} />
        What is real here?
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="notices"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.16 }}
          >
            <h2>What is real and what is a sandbox</h2>
            <p>
              Every step you see is executed by running software: database writes, signed bank notices, and transactions
              mined on an EVM chain. These are the stand-ins:
            </p>
            <ul>
              {config.notices.map((n) => (
                <li key={n.area + n.text}>
                  <b>{AREA_LABEL[n.area]}</b>
                  {n.text}
                </li>
              ))}
            </ul>
            <p className="mono">
              Contract {config.token.address} · chain id {config.chain.id} ·{" "}
              {config.sanctions.loaded ? (
                <>
                  <SanctionsListLink>sanctions list</SanctionsListLink>{" "}
                  {`${config.sanctions.entryCount.toLocaleString("en-SG")} entries fetched ${config.sanctions.fetchedAt ? new Date(config.sanctions.fetchedAt).toLocaleString("en-SG") : ""}`}
                </>
              ) : (
                "sanctions list not loaded"
              )}
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

function Tile({
  tone,
  icon,
  label,
  big,
  text,
  go,
}: {
  tone: "ok" | "wait" | "fail" | "plain";
  icon: GlyphName;
  label: string;
  big: ReactNode;
  text: ReactNode;
  go?: { href: string; label: string };
}) {
  return (
    <article className={`card start-tile tone-${tone}`}>
      <p className="start-label">
        <Icon name={icon} size={15} />
        {label}
      </p>
      <p className="start-big">{big}</p>
      <p className="start-text">{text}</p>
      {go && (
        <Link className="start-go" href={go.href}>
          {go.label} <Icon name="arrow" size={14} />
        </Link>
      )}
    </article>
  );
}

/**
 * Where to start: what is waiting for an officer, whether the three records agree, and who holds the
 * coin. Each tile says it in a line and points at the tab with the detail.
 */
function StartHere({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { recon, config } = state;
  const nameOf = (id: string) => state.customers.find((c) => c.id === id)?.legalName ?? "a partner";
  const waiting = [
    ...state.mintRequests.filter((m) => m.status === "awaiting_approval").map((m) => ({ cents: m.amountCents, who: m.customerId, kind: "coins for" })),
    ...state.redemptions.filter((r) => r.status === "awaiting_approval").map((r) => ({ cents: r.amountCents, who: r.customerId, kind: "cash for" })),
  ];
  const total = waiting.reduce((sum, w) => sum + w.cents, 0);
  const holders = state.holders.filter((h) => h.balanceCents > 0);
  const balanced = recon.status === "balanced";

  return (
    <section className="start-here" aria-label="Start here">
      {waiting.length > 0 ? (
        <Tile
          tone="wait"
          icon="keys"
          label="Waiting for an officer"
          big={`${waiting.length} ${waiting.length === 1 ? "request" : "requests"}`}
          text={
            waiting.length === 1
              ? oneStop(`${sgd(waiting[0].cents)} of ${waiting[0].kind} ${nameOf(waiting[0].who)}.`)
              : `${sgd(total)} in all. Nothing moves until they are approved.`
          }
          go={{ href: "/console?tab=approvals", label: "Review" }}
        />
      ) : (
        <Tile
          tone="ok"
          icon="check"
          label="Waiting for an officer"
          big="Nothing"
          text="Requests above the written policy's limit land here for approval."
        />
      )}
      <Tile
        tone={balanced ? "ok" : "fail"}
        icon={balanced ? "scale" : "stop"}
        label="The books"
        big={balanced ? "Balanced" : "Out of balance"}
        text={balanced ? `Bank, ledger and blockchain agree. Checked ${clock(recon.checkedAt)}.` : recon.note}
        go={{ href: "/console?tab=books", label: "See the books" }}
      />
      <Tile
        tone="plain"
        icon="wallet"
        label={`Who holds ${config.token.symbol}`}
        big={`${holders.length} ${holders.length === 1 ? "wallet" : "wallets"}`}
        text={`${amount(holders.reduce((s, h) => s + h.balanceCents, 0))} ${config.token.symbol} in circulation, read from the chain.`}
        go={{ href: "/console?tab=books", label: "See who" }}
      />
    </section>
  );
}

/**
 * The console's first tab, the place to start: what needs an officer and whether the books agree,
 * then cash against coins, the newest flow on the issuance line and the latest events. The books in
 * full and the blocks have their own tab. Watching only: nothing here acts on the system.
 */
export function Overview({ demo }: { demo: Demo }) {
  return (
    <div className="console-overview">
      <LiveBar demo={demo} />
      <StartHere demo={demo} />
      <Balance demo={demo} />
      <Stage demo={demo} />
      <Feed demo={demo} limit={6} />
    </div>
  );
}

/** The detail behind "The books": the three-way check, the ledger and its entries, the holders and keys, the blocks. */
export function BooksTab({ demo }: { demo: Demo }) {
  return (
    <div className="console-overview">
      {/* The public record first: the real blocks of the public chain, ours coloured, each one a link. */}
      <Blocks demo={demo} />
      <Books demo={demo} keys={false} />
    </div>
  );
}
