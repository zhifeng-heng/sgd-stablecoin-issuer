import { useEffect, useMemo, type ReactNode } from "react";
import { PRESENTER_MODE, authKey, type Auth } from "../api";
import { navigate, useLocation } from "../router";
import { setStaff, useStaff, type StaffSession } from "../session";
import { useDemo } from "../useDemo";
import { Controls } from "../components/Controls";
import { LoginForm, Nav, Waiting } from "../components/Nav";
import { Alert, useAction } from "../components/ui";
import { Keys, Partners } from "./console/Admin";
import { Overview } from "./console/Overview";
import { Queue } from "./console/Queue";

/*
 * The issuer's back office, in one place: the books live, the approval queue, partners, the coin's
 * emergency controls and the signing keys. It replaces the old control room and officer console,
 * which had grown to show the same approvals and the same controls twice.
 *
 * Who sees what. Signed in, every officer sees the overview and the queue, and an admin also sees
 * partners, controls and keys. On a local npm run demo the overview opens without signing in, so it
 * works as a wall display; every tab that acts on the system asks for a sign-in first.
 */

type TabKey = "overview" | "approvals" | "partners" | "controls" | "keys";
const TABS: { key: TabKey; label: string; adminOnly: boolean }[] = [
  { key: "overview", label: "Overview", adminOnly: false },
  { key: "approvals", label: "Approvals", adminOnly: false },
  { key: "partners", label: "Partners", adminOnly: true },
  { key: "controls", label: "Controls", adminOnly: true },
  { key: "keys", label: "Keys", adminOnly: true },
];
const isTab = (value: string | null): value is TabKey => TABS.some((t) => t.key === value);

/** What each tab needs a sign-in for, said on the tab itself when nobody is signed in. */
const SIGN_IN_WHY: Record<Exclude<TabKey, "overview">, [string, string]> = {
  approvals: ["Sign in to approve", "Officers approve as themselves, so every approval is recorded with a name. Treasury and compliance can approve; one person can never approve the same request twice."],
  partners: ["Sign in as an admin", "Admins add partners, hand out their access keys and rotate them."],
  controls: ["Sign in as an admin", "Freezing a wallet, pausing the coin and setting the minting limit are real transactions signed with the issuer's keys."],
  keys: ["Sign in as an admin", "The issuer's signing keys and how much gas each has left."],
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
  const isAdmin = session?.user.roles.includes("admin") ?? false;
  // Signed out (a local demo), every tab shows, each saying what it needs. Signed in, admin tabs only for admins.
  const visible = TABS.filter((t) => !t.adminOnly || !session || isAdmin);
  const current = visible.some((t) => t.key === tab) ? tab : "overview";
  const waiting = state.mintRequests.filter((m) => m.status === "awaiting_approval").length + state.redemptions.filter((r) => r.status === "awaiting_approval").length;
  const lowKeys = (state.keys ?? []).filter((k) => k.low).length;
  const badge: Partial<Record<TabKey, ReactNode>> = {
    approvals: waiting > 0 ? <span className="tab-count wait">{waiting}</span> : null,
    keys: lowKeys > 0 ? <span className="tab-count fail">{lowKeys} low</span> : null,
  };

  const signIn = (key: Exclude<TabKey, "overview">) => <LoginForm title={SIGN_IN_WHY[key][0]} why={SIGN_IN_WHY[key][1]} />;

  return (
    <>
      <div className="tabs console-tabs" role="tablist" aria-label="Issuer console">
        {visible.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={current === t.key}
            className={current === t.key ? "on" : ""}
            onClick={() => {
              act.clear();
              navigate(t.key === "overview" ? "/console" : `/console?tab=${t.key}`, { replace: true });
            }}
          >
            {t.label}
            {badge[t.key]}
          </button>
        ))}
      </div>

      <main className="console" role="tabpanel" aria-label={TABS.find((t) => t.key === current)!.label}>
        {current === "overview" && <Overview demo={demo} />}
        {current === "approvals" && (session ? <Queue demo={demo} session={session} /> : signIn("approvals"))}
        {current === "partners" && (session ? <Partners demo={demo} /> : signIn("partners"))}
        {current === "controls" &&
          (session ? (
            <section className="panel">
              {act.error && <Alert text={act.error} onClose={act.clear} />}
              <Controls demo={demo} act={act} />
            </section>
          ) : (
            signIn("controls")
          ))}
        {current === "keys" && (session ? <Keys demo={demo} /> : signIn("keys"))}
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
          The issuer's back office: the books live, the approval queue, partners and the coin's controls.
          {!staff && auth && " Watching needs no sign-in on this local demo; anything that acts does."}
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

/** Old links to the control room land on the console's overview, which is what it became. */
export function ControlRoomRedirect() {
  useEffect(() => {
    navigate("/console", { replace: true });
  }, []);
  return null;
}

