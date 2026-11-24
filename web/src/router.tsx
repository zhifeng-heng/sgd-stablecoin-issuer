import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

/** Path routing on the History API. Four routes do not need a router dependency. */

const NAV_EVENT = "vanda:navigate";

function subscribe(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener(NAV_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(NAV_EVENT, listener);
  };
}

const snapshot = () => window.location.pathname + window.location.search;

export function useLocation(): { path: string; search: URLSearchParams } {
  const href = useSyncExternalStore(subscribe, snapshot);
  const url = new URL(href, window.location.origin);
  return { path: url.pathname.replace(/\/+$/, "") || "/", search: url.searchParams };
}

export function navigate(to: string, { replace = false } = {}) {
  if (replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  window.dispatchEvent(new Event(NAV_EVENT));
  if (!replace) window.scrollTo({ top: 0 });
}

/** An <a> that navigates in-app for internal paths and behaves normally for everything else. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const internal = href.startsWith("/") && !href.startsWith("//");
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (!internal || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (rest.target && rest.target !== "_self") return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}

/**
 * The issuer hands out tracking links that carry their own access token. They may point at this web app
 * or at the issuer; either way the id and token are what matter, so this turns them into an in-app path.
 */
export function trackerParams(trackingUrl: string): { id: string; t: string } | null {
  try {
    const url = new URL(trackingUrl, window.location.origin);
    const match = url.pathname.match(/\/flows\/([^/]+)\/?$/);
    const t = url.searchParams.get("t");
    return match && t ? { id: decodeURIComponent(match[1]), t } : null;
  } catch {
    return null;
  }
}

export function trackerHref(trackingUrl: string): string {
  const p = trackerParams(trackingUrl);
  return p ? `/flows/${encodeURIComponent(p.id)}?t=${encodeURIComponent(p.t)}` : trackingUrl;
}

/**
 * A link to the flow tracker. It always opens in its own browser tab: every page that offers one is a
 * page you are in the middle of (a demo, an approval queue, a walkthrough), and the tracker is
 * something to watch beside it, not instead of it. `to` is an in-app path from trackerHref().
 */
export function TrackerLink({ to, children, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "target" | "rel"> & { to: string }) {
  return (
    <a href={to} target="_blank" rel="noopener" {...rest}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
