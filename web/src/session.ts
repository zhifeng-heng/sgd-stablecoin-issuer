import { useSyncExternalStore } from "react";
import type { IsoTime } from "../../shared/types";
import type { StaffUser } from "../../shared/api-v1";

/**
 * What this browser remembers between page loads. Staff logins, partner API keys and the partner's
 * sandbox bank secret live in sessionStorage (this tab only). If storage is blocked they live in memory
 * for this page load. Every access is wrapped: a private window may throw on read or write.
 */

function readJson<T>(storage: "session" | "local", key: string): T | null {
  try {
    const raw = (storage === "session" ? sessionStorage : localStorage).getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(storage: "session" | "local", key: string, value: unknown): void {
  try {
    const store = storage === "session" ? sessionStorage : localStorage;
    if (value === null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked: the value lasts for this page load only */
  }
}

/** A tiny observable value backed by storage, readable from React with useSyncExternalStore. */
function storedValue<T>(storage: "session" | "local", key: string, accept: (v: T) => boolean = () => true) {
  const first = readJson<T>(storage, key);
  let current: T | null = first !== null && accept(first) ? first : null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  return {
    get: () => current,
    set(value: T | null) {
      current = value;
      writeJson(storage, key, value);
      emit();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/* ───────────── Staff (officers and admins) ───────────── */

export interface StaffSession {
  token: string;
  user: StaffUser;
  expiresAt: IsoTime;
}

const staff = storedValue<StaffSession>(
  "session",
  "vanda.staff.v1",
  (s) => typeof s?.token === "string" && Date.parse(s.expiresAt) > Date.now(),
);

export const getStaff = staff.get;
export const setStaff = (s: StaffSession) => staff.set(s);
export const clearStaff = () => staff.set(null);
export const useStaff = () => useSyncExternalStore(staff.subscribe, staff.get);

/* ───────────── Partner (developer portal) ───────────── */

const partnerKey = storedValue<string>("session", "vanda.partner.key.v1", (k) => typeof k === "string" && k.length > 0);
export const setPartnerKey = (k: string | null) => partnerKey.set(k);
export const usePartnerKey = () => useSyncExternalStore(partnerKey.subscribe, partnerKey.get);

/** The partner's sandbox bank secret, pasted once, keyed by bank account id. */
const bankSecrets = storedValue<Record<string, string>>("session", "vanda.partner.bank.v1");
export const setBankSecret = (accountId: string, secret: string | null) => {
  const next = { ...(bankSecrets.get() ?? {}) };
  if (secret) next[accountId] = secret;
  else delete next[accountId];
  bankSecrets.set(next);
};
export const useBankSecrets = () => useSyncExternalStore(bankSecrets.subscribe, bankSecrets.get);

/* ───────────── Small per-viewer preferences ───────────── */

export function readPref(key: string): string | null {
  return readJson<string>("local", `vanda.pref.${key}`);
}
export function writePref(key: string, value: string | null): void {
  writeJson("local", `vanda.pref.${key}`, value);
}

/* ───────────── Theme ───────────── */

/** Dark unless the viewer chooses otherwise. "system" follows their own setting, and keeps following it. */
export type ThemeChoice = "light" | "dark" | "system";

const THEME_PREF = "theme";
const darkMedia = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function savedChoice(): ThemeChoice {
  const saved = readPref(THEME_PREF);
  return saved === "light" || saved === "dark" || saved === "system" ? saved : "dark";
}

let themeChoice: ThemeChoice = savedChoice();
const themeListeners = new Set<() => void>();

/** Resolves the choice and writes it where the CSS can see it: the attribute index.html sets before paint. */
function applyTheme(): void {
  const dark = themeChoice === "dark" || (themeChoice === "system" && (darkMedia?.matches ?? false));
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#070b0a" : "#ffffff");
}

darkMedia?.addEventListener("change", () => {
  if (themeChoice === "system") applyTheme();
});
applyTheme();

export function setTheme(choice: ThemeChoice): void {
  themeChoice = choice;
  writePref(THEME_PREF, choice);
  applyTheme();
  themeListeners.forEach((listener) => listener());
}

export function useTheme(): ThemeChoice {
  return useSyncExternalStore(
    (listener) => {
      themeListeners.add(listener);
      return () => themeListeners.delete(listener);
    },
    () => themeChoice,
  );
}

/** What the viewer is actually looking at right now, whichever way they chose it. */
export function resolvedTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}
