import { useEffect, useMemo, type ReactNode } from "react";
import { PRESENTER_MODE, authKey, type Auth } from "../api";
import { navigate, useLocation } from "../router";
import { setStaff, useStaff, type StaffSession } from "../session";
import { useDemo } from "../useDemo";
import { Controls } from "../components/Controls";
import { hasDemoLogins } from "../components/Account";
import { Icon } from "../components/Glyphs";
import { LoginForm, Nav, Waiting } from "../components/Nav";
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
 * login belongs to is marked. On a local npm run demo every tab shows; one the current login cannot
 * use shows a lock, and opening it offers the login that can, in one click. Elsewhere a login sees
 * only the groups it can use. Watching needs no sign-in on a local demo, so the overview works as a
 * wall display.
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

function ConsoleBody({ auth, session, tab }: { auth: Auth; session: StaffSession | null; tab: TabKey }) {
  const demo = useDemo(auth);
  const act = useAction();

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

  if (!demo.state) {
    return <Waiting offline={demo.link === "offline"} refused={demo.refused} what="Loading the issuer's books, the queue and the blockchain." />;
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
  // A local demo shows every tab, locking the ones this login cannot use. Elsewhere a login sees its
  // own groups, and the queue too, to watch it.
  const everyTab = hasDemoLogins || !session;
  const shown = (group: GroupKey) => everyTab || has(group) || group === "officers";
  const groups = GROUPS.filter((g) => shown(g.key));
  const visible = TABS.filter((t) => shown(t.group));
  const current = visible.some((t) => t.key === tab) ? tab : "overview";
  const currentGroup = TABS.find((t) => t.key === current)!.group;
  const locked = (group: GroupKey) => everyTab && !has(group);

  const waiting = state.mintRequests.filter((m) => m.status === "awaiting_approval").length + state.redemptions.filter((r) => r.status === "awaiting_approval").length;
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
                    title={locked(g.key) ? `${g.label} only` : undefined}
                    onClick={() => {
                      act.clear();
                      navigate(t.key === "overview" ? "/console" : `/console?tab=${t.key}`, { replace: true });
                    }}
                  >
                    {t.label}
                    {badge[t.key]}
                    {locked(g.key) && <Icon name="lock" size={12} />}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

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

export function ConsolePage() {
  const staff = useStaff();
  const { search } = useLocation();
  const asked = search.get("tab");
  const tab: TabKey = isTab(asked) ? asked : "overview";
  const token = staff?.token ?? null;
  // Signed in: as that officer. Not signed in on a local demo: the presenter, for watching only.
  const auth = useMemo<Auth | null>(() => (token ? { kind: "staff", token } : PRESENTER_MODE ? { kind: "presenter" } : null), [token]);

  useEffect(() => {
    document.title = "Issuer console";
  }, []);

  return (
    <div className="app">
      <Nav />
      <header className="page-head">
        <h1>Issuer console</h1>
        <p>
          The issuer's back office, live.
          {!staff && auth && " Watching needs no sign-in here; anything that acts does."}
        </p>
      </header>
      {auth ? (
        <ConsoleBody key={authKey(auth)} auth={auth} session={staff} tab={tab} />
      ) : (
        <LoginForm
          title="Sign in to the issuer console"
          why="The issuer console shows the issuer's own books and every customer, and it is where officers approve. That needs a staff login."
        />
      )}
    </div>
  );
}
