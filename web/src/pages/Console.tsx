import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { PRESENTER_MODE, type Auth } from "../api";
import { oneStop } from "../copy";
import { amount, sgd } from "../format";
import { navigate, useLocation } from "../router";
import { getStaff, setStaff, useStaff, type StaffSession } from "../session";
import { useDemo } from "../useDemo";
import { Controls } from "../components/Controls";
import { presenterSignIn, usePresenter } from "../presenter";
import { roleTitle } from "../components/Account";
import { Icon, type GlyphName } from "../components/Glyphs";
import { LoginForm, Nav, Waiting } from "../components/Nav";
import { Link } from "../router";
import { ChainBadge } from "../components/ChainBadge";
import { Alert, useAction } from "../components/ui";
import { Keys, Partners } from "./console/Admin";
import { BooksTab, Overview } from "./console/Overview";
import { Queue } from "./console/Queue";

/*
 * The issuer's back office, in one place: the books live, the approval queue, partners, the coin's
 * emergency controls and the signing keys. It replaces the old control room and officer console,
 * which had grown to show the same approvals and the same controls twice.
 *
 * Who sees what. The tabs sit in three groups named after who uses them: everyone (watching the
 * books), the officers (approving), the admin (partners, controls, keys). The group the signed-in
 * login belongs to is marked. For whoever presents (the presenter kit is on: a local npm run demo,
 * or a hosted copy unlocked with the presenter code) every tab shows; one the current login cannot
 * use shows a lock, and opening it offers the login that can, in one click. Anyone else sees only
 * the groups their login can use. Watching needs no sign-in on a local demo, so the overview works
 * as a wall display.
 */

type TabKey = "overview" | "books" | "approvals" | "partners" | "controls" | "keys";
type GroupKey = "everyone" | "officers" | "admin";
const GROUPS: { key: GroupKey; label: string; tabs: { key: TabKey; label: string }[] }[] = [
  {
    key: "everyone",
    label: "Everyone",
    tabs: [
      { key: "overview", label: "Overview" },
      { key: "books", label: "Books" },
    ],
  },
  { key: "officers", label: "Officers", tabs: [{ key: "approvals", label: "Approvals" }] },
  {
    key: "admin",
    label: "Admin",
    tabs: [
      { key: "partners", label: "Partners" },
      { key: "controls", label: "Controls" },
      { key: "keys", label: "Keys" },
    ],
  },
];
const TABS = GROUPS.flatMap((g) => g.tabs.map((t) => ({ ...t, group: g.key })));
const isTab = (value: string | null): value is TabKey => TABS.some((t) => t.key === value);

/** Who a tab is for, said on the tab when the current login is not them. */
const DOOR: Record<Exclude<TabKey, "overview" | "books">, [string, string]> = {
  approvals: [
    "Approvals are for the officers",
    "The treasury and compliance officers approve, each as themselves, so every approval carries a name. Large payments need both of them.",
  ],
  partners: ["Partners are the admin's", "The admin adds partners, hands out their access keys and rotates them."],
  controls: [
    "Controls are the admin's",
    "Freezing a wallet, pausing the coin and setting the minting limit are real transactions signed with the issuer's keys.",
  ],
  keys: ["Keys are the admin's", "The issuer's signing keys, what each one may do and how much gas each has left."],
};

interface Arrival {
  id: string;
  kind: "mint" | "redemption";
  cents: number;
  who: string;
}

/**
 * The request that has just landed for an officer while this console was open. What was already
 * waiting when the page opened is not news. It clears when the request is decided, when dismissed,
 * or by itself after half a minute.
 */
function useArrival(waiting: Arrival[] | null): [Arrival | null, () => void] {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Arrival | null>(null);
  const ids = waiting ? waiting.map((w) => w.id).join(",") : null;

  useEffect(() => {
    if (!waiting) return; // the books have not loaded yet
    if (seen.current === null) {
      seen.current = new Set(waiting.map((w) => w.id));
      return;
    }
    const arrived = waiting.filter((w) => !seen.current!.has(w.id));
    for (const w of arrived) seen.current.add(w.id);
    if (arrived.length > 0) setFresh(arrived[arrived.length - 1]);
    else setFresh((now) => (now && !waiting.some((w) => w.id === now.id) ? null : now));
    // `ids` stands for `waiting`: the same requests in the same order.
  }, [ids]);

  useEffect(() => {
    if (!fresh) return;
    const timer = setTimeout(() => setFresh(null), 30_000);
    return () => clearTimeout(timer);
  }, [fresh]);

  return [fresh, () => setFresh(null)];
}

/** Slides in when a request arrives, so eyes go to the issuer's screen at the moment it matters. */
function ArrivalNotice({ arrival, symbol, onReview, onClose }: { arrival: Arrival | null; symbol: string; onReview: () => void; onClose: () => void }) {
  return (
    <AnimatePresence>
      {arrival && (
        <motion.aside
          key={arrival.id}
          className="arrival"
          role="status"
          initial={{ opacity: 0, x: 40 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 40 }}
          transition={{ duration: 0.22 }}
        >
          <span className="arrival-icon" aria-hidden="true">
            <Icon name={arrival.kind === "mint" ? "cube" : "flame"} size={18} />
          </span>
          <div>
            <p className="arrival-label">New request</p>
            <p className="arrival-text">
              {oneStop(
                arrival.kind === "mint"
                  ? `${arrival.who} has paid ${sgd(arrival.cents)} and asks for coins.`
                  : `${arrival.who} asks for ${amount(arrival.cents)} ${symbol} back as cash.`,
              )}
            </p>
            <div className="arrival-actions">
              <button type="button" className="btn primary" onClick={onReview}>
                Review <Icon name="arrow" size={13} />
              </button>
              <button type="button" className="btn ghost" onClick={onClose}>
                Dismiss
              </button>
            </div>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}

function ConsoleBody({ auth, session, tab, title }: { auth: Auth; session: StaffSession | null; tab: TabKey; title: ReactNode }) {
  const demo = useDemo(auth);
  const act = useAction();
  const presenting = usePresenter().kit !== null;

  // Refresh this officer's roles from the issuer once per session; a 401 here ends the session.
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    demo.api
      .me()
      .then(({ user }) => {
        if (!cancelled && JSON.stringify(user) !== JSON.stringify(session.user)) setStaff({ ...session, user });
      })
      .catch(() => {
        /* a 401 already cleared the session; anything else leaves it as it is */
      });
    return () => {
      cancelled = true;
    };
    // Once per session token on purpose: `session` itself changes when this effect updates it.
  }, [session?.token]);

  // Everything waiting for an officer: the count on the Approvals tab, and the notice when one arrives.
  const loaded = demo.state;
  const nameOf = (id: string) => loaded?.customers.find((c) => c.id === id)?.legalName ?? "A partner";
  const queue: Arrival[] | null = loaded && [
    ...loaded.mintRequests.filter((m) => m.status === "awaiting_approval").map((m) => ({ id: m.id, kind: "mint" as const, cents: m.amountCents, who: nameOf(m.customerId) })),
    ...loaded.redemptions.filter((r) => r.status === "awaiting_approval").map((r) => ({ id: r.id, kind: "redemption" as const, cents: r.amountCents, who: nameOf(r.customerId) })),
  ];
  const [arrival, dismissArrival] = useArrival(queue);

  // The page's title, with the chain it runs on at the right, as on the guided demo.
  const head = (
    <header className="page-head portal-head">
      {title}
      {demo.state && <ChainBadge demo={demo} />}
    </header>
  );

  if (!demo.state) {
    return (
      <>
        {head}
        <Waiting offline={demo.link === "offline"} refused={demo.refused} what="Loading the issuer's books, the queue and the blockchain." />
      </>
    );
  }

  const state = demo.state;
  const rolesOf: Record<GroupKey, string[] | null> = {
    everyone: null,
    officers: state.config.policy.approvers.map((a) => a.id),
    admin: ["admin"],
  };
  const has = (group: GroupKey) => {
    const roles = rolesOf[group];
    return !roles || (session?.user.roles.some((r) => roles.includes(r)) ?? false);
  };
  // Whoever presents (the presenter kit is on) sees every tab, locked where this login cannot use it,
  // since the login that can is one click away. Otherwise a login sees its own groups, and the queue
  // too, to watch it.
  const everyTab = presenting || !session;
  const shown = (group: GroupKey) => everyTab || has(group) || group === "officers";
  const groups = GROUPS.filter((g) => shown(g.key));
  const visible = TABS.filter((t) => shown(t.group));
  const current = visible.some((t) => t.key === tab) ? tab : "overview";
  const currentGroup = TABS.find((t) => t.key === current)!.group;
  const locked = (group: GroupKey) => everyTab && !has(group);

  const waiting = queue!.length;
  const lowKeys = (state.keys ?? []).filter((k) => k.low).length;
  const badge: Partial<Record<TabKey, ReactNode>> = {
    approvals: waiting > 0 ? <span className="tab-count wait">{waiting}</span> : null,
    keys: lowKeys > 0 ? <span className="tab-count fail">{lowKeys} low</span> : null,
  };

  const door = (key: Exclude<TabKey, "overview" | "books">, group: GroupKey) => (
    <LoginForm title={DOOR[key][0]} why={DOOR[key][1]} roles={rolesOf[group] ?? undefined} />
  );

  return (
    <>
      {head}
      <div className="tabs console-tabs" role="tablist" aria-label="Issuer console">
        {groups.map((g) => {
          const mine = Boolean(session) && rolesOf[g.key] !== null && has(g.key);
          return (
            <div key={g.key} className={`tab-group${mine ? " mine" : ""}`} role="presentation">
              <span className="tab-group-label" aria-hidden="true">
                {g.label}
                {mine && <em>you</em>}
              </span>
              <div className="tab-group-tabs" role="presentation">
                {g.tabs.map((t) => (
                  <button
                    key={t.key}
                    role="tab"
                    aria-selected={current === t.key}
                    aria-label={`${t.label}, ${g.label.toLowerCase()}${locked(g.key) ? ", needs another login" : ""}`}
                    className={`${current === t.key ? "on" : ""}${locked(g.key) ? " locked" : ""}`}
                    data-tip={locked(g.key) ? `For the ${g.label.toLowerCase()}: opening it switches login` : undefined}
                    onClick={() => {
                      act.clear();
                      navigate(t.key === "overview" ? "/console" : `/console?tab=${t.key}`, { replace: true });
                    }}
                  >
                    <span className="tab-label">{t.label}</span>
                    {badge[t.key]}
                    {locked(g.key) && (
                      <span className="tab-lock" aria-hidden="true">
                        <Icon name="lock" size={11} />
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* On Approvals the request itself has just appeared in the list; anywhere else, say so. */}
      <ArrivalNotice
        arrival={current === "approvals" ? null : arrival}
        symbol={state.config.token.symbol}
        onClose={dismissArrival}
        onReview={() => {
          dismissArrival();
          navigate("/console?tab=approvals", { replace: true });
        }}
      />

      <main className="console" role="tabpanel" aria-label={TABS.find((t) => t.key === current)!.label}>
        {current === "overview" && <Overview demo={demo} />}
        {current === "books" && <BooksTab demo={demo} />}
        {current !== "overview" && current !== "books" && (locked(currentGroup) || !session) && door(current, currentGroup)}
        {!locked(currentGroup) && session && (
          <>
            {current === "approvals" && <Queue demo={demo} session={session} />}
            {current === "partners" && <Partners demo={demo} />}
            {current === "controls" && (
              <section className="panel">
                {act.error && <Alert text={act.error} onClose={act.clear} />}
                <Controls demo={demo} act={act} />
              </section>
            )}
            {current === "keys" && <Keys demo={demo} />}
          </>
        )}
      </main>
    </>
  );
}

/** What staff find once signed in, one line per tab, beside the sign-in: the same panel as the partner portal's. */
const INSIDE: [GlyphName, string, string][] = [
  ["eye", "Overview", "The money live: cash against coins, and each payment moving down the line."],
  ["scale", "Books", "Bank, ledger and chain side by side, and the public blocks as they are sealed."],
  ["check", "Approvals", "Large payments wait here for the treasury and compliance officers."],
  ["user", "Partners", "Add partners, hand out their API keys and rotate them."],
  ["shield", "Controls", "Freeze a wallet, pause the coin, set the minting limit: on-chain."],
  ["keys", "Keys", "The issuer's signing keys, what each may do and the gas each has left."],
];

function Inside() {
  return (
    <aside className="card portal-inside" aria-labelledby="inside-title">
      <h2 id="inside-title">What's inside</h2>
      <ul>
        {INSIDE.map(([icon, title, line]) => (
          <li key={title}>
            <span className="inside-icon" aria-hidden="true">
              <Icon name={icon} size={16} />
            </span>
            <span>
              <b>{title}</b>
              <small>{line}</small>
            </span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export function ConsolePage() {
  const staff = useStaff();
  const { search } = useLocation();
  const asked = search.get("tab");
  const tab: TabKey = isTab(asked) ? asked : "overview";
  const token = staff?.token ?? null;
  // Signed in: as that officer. Not signed in on a local demo: the presenter, for watching only.
  const auth = useMemo<Auth | null>(() => (token ? { kind: "staff", token } : PRESENTER_MODE ? { kind: "presenter" } : null), [token]);

  // A window opened to be one officer's (?as=<username>) signs in as them by itself, when presenting.
  const as = search.get("as");
  const { kit } = usePresenter();
  useEffect(() => {
    if (!as || !kit) return;
    const drop = () => navigate(tab === "overview" ? "/console" : `/console?tab=${tab}`, { replace: true });
    const login = kit.logins.find((l) => l.username === as);
    if (!login || getStaff()?.user.username === login.username) return drop();
    presenterSignIn(login.username)
      .catch(() => undefined)
      .finally(drop);
  }, [as, kit]);

  // The tab says who is at this screen, so two windows side by side can be told apart at a glance.
  const title = staff ? `${roleTitle(staff.user.roles)} · Issuer console` : "Issuer console";
  useEffect(() => {
    document.title = title;
  }, [title]);

  return (
    <div className="app">
      <Nav />
      {auth ? (
        // Not remounted when the login changes (a locked tab signs in as whoever can use it): the
        // books stay on screen while the new login's snapshot loads, instead of a loading page.
        <ConsoleBody
          auth={auth}
          session={staff}
          tab={tab}
          title={
            <div>
              <h1>Issuer console</h1>
              <p>
                The issuer's back office, live.
                {!staff && " Watching needs no sign-in here; anything that acts does."}
              </p>
            </div>
          }
        />
      ) : (
        <>
          <header className="page-head portal-head">
            <div>
              <h1>Issuer console</h1>
              <p>The issuer's back office, live: the books, the approvals, the partners and the coin's own controls.</p>
            </div>
            <Link href="/demo" className="btn">
              <Icon name="spark" size={15} />
              Guided demo, no sign-in
              <Icon name="arrow" size={13} />
            </Link>
          </header>
          <main className="dev">
          <div className="portal-welcome">
            <LoginForm
              className="key-entry"
              title="Sign in to the issuer console"
              why="The issuer's own books and every partner, and where officers approve. Staff sign in with their own login."
            />
            <Inside />
          </div>
        </main>
        </>
      )}
    </div>
  );
}
