import type { PresenterKit } from "./presenter";

/*
 * Presenting side by side: the partner's screen and the issuer's screen as two windows, left and
 * right halves of the display, so an audience sees one party act and the other react.
 *
 * A window opened this way is one party's screen for as long as it lives. A browser keeps a window's
 * name across page loads, so the name says whose it is: no address parameter to lose on the way, and
 * a reload keeps it. Such a window shows only its own party's pages and says whose screen it is.
 */

export type Side = "partner" | "issuer";

const WINDOW: Record<Side, string> = { partner: "vanda-partner", issuer: "vanda-issuer" };

export const SIDE: Side | null =
  typeof window === "undefined" ? null : window.name === WINDOW.partner ? "partner" : window.name === WINDOW.issuer ? "issuer" : null;

// For the stylesheet: each side's window wears its own colour.
if (SIDE) document.documentElement.dataset.side = SIDE;

export const SIDE_HOME: Record<Side, string> = { partner: "/partner", issuer: "/console" };

/** The officer the issuer's window opens as: one who approves, so the first request can be acted on. */
const firstOfficer = (kit: PresenterKit | null) =>
  (kit?.logins.find((l) => l.roles.some((r) => r !== "admin")) ?? kit?.logins[0])?.username ?? null;

/**
 * Opens both windows, each signing in by itself (`?as=`). Returns which ones the browser let through:
 * most allow one new window per click until pop-ups are allowed for the site.
 */
export function openSideBySide(kit: PresenterKit | null): Record<Side, boolean> {
  const screen = window.screen as Screen & { availLeft?: number; availTop?: number };
  const left = screen.availLeft ?? 0;
  const top = screen.availTop ?? 0;
  const half = Math.floor(screen.availWidth / 2);
  const features = (x: number) => `popup=yes,left=${x},top=${top},width=${half},height=${screen.availHeight}`;
  const officer = firstOfficer(kit);

  const partner = window.open("/partner?as=partner", WINDOW.partner, features(left));
  const issuer = window.open(`/console${officer ? `?as=${encodeURIComponent(officer)}` : ""}`, WINDOW.issuer, features(left + half));
  partner?.focus();
  issuer?.focus();
  return { partner: partner !== null, issuer: issuer !== null };
}
