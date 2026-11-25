import { useEffect, useState, useSyncExternalStore } from "react";
import type { StaffUser } from "../../shared/api-v1";
import { ApiFailure, PRESENTER_CODE, issuerApi, presenterApi, presenterKitOffered, type DemoPartner } from "./api";
import { getStaff, setStaff } from "./session";

/*
 * The presenter kit, in the browser. Whoever presents the demo holds one code instead of every staff
 * password and the demo partner's key; with it the sign-in pages offer one click per login. Signing
 * in that way opens an ordinary staff session, so every approval still carries the officer's name.
 *
 * Where the code comes from:
 *  - a local `npm run demo` builds it in, so the buttons are there from the start;
 *  - a hosted copy: the presenter types it once on a sign-in page, or opens the presenter link
 *    (…/#presenter=<code>). It is then kept in this browser, so every window it opens has it, until
 *    "Turn off".
 */

export interface PresenterKit {
  logins: StaffUser[];
  partner: DemoPartner | null;
}

const KEY = "vanda.presenter.code";

function stored(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}
function store(code: string | null): void {
  try {
    if (code) localStorage.setItem(KEY, code);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the code lasts for this page load only */
  }
}

/** A presenter link carries the code after the #, which a browser never sends to a server. Take it and tidy the address. */
function fromLink(): string {
  if (typeof window === "undefined") return "";
  const match = window.location.hash.match(/^#presenter=([A-Za-z0-9_-]{24,200})$/);
  if (!match) return "";
  history.replaceState(history.state, "", window.location.pathname + window.location.search);
  store(match[1]);
  return match[1];
}

let code = PRESENTER_CODE || fromLink() || stored();

// A presenter link opened on the page already showing (only the part after # changed) does not reload it.
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    const given = fromLink();
    if (given && given !== code) {
      code = given;
      void load();
    }
  });
}
let kit: PresenterKit | null = null;
let loading = code !== "";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

async function load(): Promise<void> {
  if (!code) return;
  loading = true;
  emit();
  try {
    kit = await presenterApi(code).kit();
  } catch (e) {
    kit = null;
    // A code this issuer does not accept is no use: forget it, unless the build supplied it.
    if (e instanceof ApiFailure && (e.status === 401 || e.status === 404) && !PRESENTER_CODE) {
      store(null);
      code = "";
    }
  } finally {
    loading = false;
    emit();
  }
}
void load();

/** Fetches the kit again, for instance after demo data created the demo partner. */
export const refreshPresenterKit = () => load();

/** Turns one-click sign-in on in this browser. Throws with a sentence to show when the code is not accepted. */
export async function unlockPresenter(given: string): Promise<void> {
  const next = given.trim();
  if (!next) throw new Error("Enter the presenter code.");
  let fetched: PresenterKit;
  try {
    fetched = await presenterApi(next).kit();
  } catch (e) {
    if (e instanceof ApiFailure && e.status === 401) throw new Error("That is not this issuer's presenter code.");
    if (e instanceof ApiFailure && e.status === 404) throw new Error("This issuer has no presenter code set.");
    throw e;
  }
  code = next;
  kit = fetched;
  store(next);
  emit();
}

/** Turns it off again: this browser forgets the code. Sessions already open stay open. */
export function lockPresenter(): void {
  if (PRESENTER_CODE) return;
  store(null);
  code = "";
  kit = null;
  emit();
}

/*
 * Signing in by itself. With the presenter code, a sign-in page does not wait for a click: the console
 * signs in as the officer the page needs, the partner portal as the demo partner. Signing out stops
 * that in this tab until the next sign-in, so it never signs straight back in.
 */
type Party = "staff" | "partner";
const pauseKey = (party: Party) => `vanda.presenter.paused.${party}`;
export function autoSignIn(party: Party): boolean {
  try {
    return sessionStorage.getItem(pauseKey(party)) === null;
  } catch {
    return true;
  }
}
export function pauseAutoSignIn(party: Party): void {
  try {
    sessionStorage.setItem(pauseKey(party), "1");
  } catch {
    /* storage blocked: signing out still works, it just may sign in again on the next page */
  }
}
export function resumeAutoSignIn(party: Party): void {
  try {
    sessionStorage.removeItem(pauseKey(party));
  } catch {
    /* nothing to undo */
  }
}

/** Signs in as `username` with the presenter code, then ends the session it replaces. */
export async function presenterSignIn(username: string): Promise<void> {
  if (!code) throw new Error("One-click sign-in is not on in this browser.");
  const before = getStaff()?.token;
  const res = await presenterApi(code).login(username);
  resumeAutoSignIn("staff");
  setStaff({ token: res.token, user: res.user, expiresAt: res.expiresAt });
  if (before) issuerApi({ kind: "staff", token: before }).logout().catch(() => undefined);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * `kit` is null until a code is known and accepted. `builtIn` says the build supplied the code (a
 * local demo), so there is nothing to turn off.
 */
export function usePresenter(): { kit: PresenterKit | null; loading: boolean; builtIn: boolean } {
  const current = useSyncExternalStore(subscribe, () => kit);
  const busy = useSyncExternalStore(subscribe, () => loading);
  return { kit: current, loading: busy, builtIn: PRESENTER_CODE !== "" };
}

let offered: Promise<boolean> | null = null;
/** Whether to show the presenter code's field: the issuer has a kit and this browser has not unlocked it. */
export function usePresenterOffered(): boolean {
  const { kit: current, loading: busy } = usePresenter();
  const [yes, setYes] = useState(false);
  useEffect(() => {
    if (current || busy) return;
    let cancelled = false;
    (offered ??= presenterKitOffered()).then((v) => !cancelled && setYes(v));
    return () => {
      cancelled = true;
    };
  }, [current, busy]);
  return yes && !current && !busy;
}
