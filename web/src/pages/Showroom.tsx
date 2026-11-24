import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { PRESENTER_MODE, type Auth } from "../api";
import { useStaff } from "../session";
import { useDemo, type Demo } from "../useDemo";
import { Books } from "../components/Books";
import { Deck } from "../components/Deck";
import { Icon } from "../components/Glyphs";
import { LoginForm, Nav, Waiting } from "../components/Nav";
import { Balance, Blocks, Feed } from "../components/Panels";
import { Stage } from "../components/Stage";

const AREA_LABEL = { bank: "Money", chain: "Blockchain", identity: "Identity", keys: "Keys" } as const;

function Header({ demo }: { demo: Demo }) {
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

function Showroom({ auth }: { auth: Auth }) {
  const demo = useDemo(auth);
  const coin = demo.state?.config.brand.coinName;
  useEffect(() => {
    document.title = coin ? `${coin}: the control room` : "The control room";
  }, [coin]);
  if (!demo.state) {
    return (
      <div className="app">
        <Nav />
        <Waiting
          offline={demo.link === "offline"}
          refused={demo.refused}
          what="Loading the live state of the bank, the books and the blockchain."
        />
      </div>
    );
  }
  return (
    <div className="app">
      <Nav />
      <Header demo={demo} />
      <main>
        <Balance demo={demo} />
        <Stage demo={demo} />
        <Deck demo={demo} />
        <Blocks demo={demo} />
        <div className="split">
          <Feed demo={demo} />
          <Books demo={demo} />
        </div>
      </main>
      <footer className="foot">
        {demo.state.config.brand.coinName} is a working prototype. Money is sandbox test money and no coin here has any
        value.
      </footer>
    </div>
  );
}

/**
 * The control room (route /showroom; it was the showroom, and the code still calls it that). In presenter mode (local `npm run demo`) it works without a login, as it always has.
 * Anywhere else it needs a staff login, because the issuer's internal state is not public.
 */
export function ShowroomPage() {
  const staff = useStaff();
  useEffect(() => {
    document.title = "Mint Control";
  }, []);
  const token = staff?.token ?? null;
  const auth = useMemo<Auth | null>(
    () => (PRESENTER_MODE ? { kind: "presenter" } : token ? { kind: "staff", token } : null),
    [token],
  );

  if (!auth) {
    return (
      <div className="app">
        <Nav />
        <LoginForm
          title="Sign in to the control room"
          why="The control room shows the issuer's internal state: the trust account, the books and every customer. That needs a staff login."
        />
      </div>
    );
  }
  return <Showroom key={auth.kind} auth={auth} />;
}
