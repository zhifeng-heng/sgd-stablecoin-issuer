import { useEffect, useMemo } from "react";
import type { Auth } from "../api";
import { setStaff, useStaff, type StaffSession } from "../session";
import { useDemo } from "../useDemo";
import { LoginForm, Nav, Waiting } from "../components/Nav";
import { Admin } from "./console/Admin";
import { Queue } from "./console/Queue";

function ConsoleBody({ session }: { session: StaffSession }) {
  const auth = useMemo<Auth>(() => ({ kind: "staff", token: session.token }), [session.token]);
  const demo = useDemo(auth);

  // Refresh this officer's roles from the issuer once per session; a 401 here ends the session.
  useEffect(() => {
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
  }, [session.token]);

  if (!demo.state) {
    return (
      <Waiting offline={demo.link === "offline"} refused={demo.refused} what="Loading the approval queue and the issuer's state." />
    );
  }
  return (
    <main className="console">
      <Queue demo={demo} session={session} />
      {session.user.roles.includes("admin") && <Admin demo={demo} />}
    </main>
  );
}

export function ConsolePage() {
  const staff = useStaff();
  useEffect(() => {
    document.title = "Officer console";
  }, []);
  return (
    <div className="app">
      <Nav />
      <header className="page-head">
        <h1>Officer console</h1>
        <p>Approve what the written policy cannot. Every approval is recorded with your name and the time.</p>
      </header>
      {staff ? (
        <ConsoleBody key={staff.token} session={staff} />
      ) : (
        <LoginForm
          title="Sign in as an officer"
          why="Officers approve large mints and redemptions. Administrators also manage partners and the coin's controls."
        />
      )}
    </div>
  );
}
