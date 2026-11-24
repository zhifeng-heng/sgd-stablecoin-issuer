import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { Demo } from "../../useDemo";
import { Books } from "../../components/Books";
import { Icon } from "../../components/Glyphs";
import { Balance, Blocks, Feed } from "../../components/Panels";
import { Stage } from "../../components/Stage";

const AREA_LABEL = { bank: "Money", chain: "Blockchain", identity: "Identity", keys: "Keys" } as const;

/** Whether the live feed is connected, the newest block, and what in this sandbox is a stand-in. */
function LiveBar({ demo }: { demo: Demo }) {
  const state = demo.state!;
  const { config } = state;
  const [open, setOpen] = useState(false);
  const block = demo.blocks.length ? demo.blocks[demo.blocks.length - 1].number : state.latestBlock.number;

  return (
    <header className="top slim">
      <span className={`live ${demo.link}`}>
        <i aria-hidden="true" />
        {demo.link === "live" ? `${config.chain.name} · block ${block.toLocaleString("en-SG")}` : "Reconnecting to the issuer…"}
      </span>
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
              Contract {config.token.address} · chain id {config.chain.id} · sanctions list{" "}
              {config.sanctions.loaded
                ? `${config.sanctions.entryCount.toLocaleString("en-SG")} entries fetched ${config.sanctions.fetchedAt ? new Date(config.sanctions.fetchedAt).toLocaleString("en-SG") : ""}`
                : "not loaded"}
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

/**
 * The console's first tab: the issuer's whole position at a glance, live. Cash in the trust account
 * against coins in existence, the newest flow on the issuance line, the blocks holding our
 * transactions, every event and the books. Watching only: nothing here acts on the system.
 */
export function Overview({ demo }: { demo: Demo }) {
  return (
    <div className="console-overview">
      <LiveBar demo={demo} />
      <Balance demo={demo} />
      <Stage demo={demo} />
      <Blocks demo={demo} />
      <div className="split">
        <Feed demo={demo} />
        <Books demo={demo} />
      </div>
    </div>
  );
}
