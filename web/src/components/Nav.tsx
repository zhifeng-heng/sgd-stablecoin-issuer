import { useState, type FormEvent, type ReactNode } from "react";
import { ApiFailure, errorText, staffAuth, ISSUER_URL } from "../api";
import { Link, useLocation } from "../router";
import { setStaff, setTheme, useTheme, type ThemeChoice } from "../session";
import { usePublicConfig } from "../useFlow";
import { autoSignIn, resumeAutoSignIn, usePresenter } from "../presenter";
import { openSideBySide, SIDE, SIDE_HOME, type Side } from "../side";
import { AccountMenu, AutoSwitch, PresenterUnlock, QuickSignIn, useCandidates } from "./Account";
import { Icon, Orchid, UiScale } from "./Glyphs";
import { ResetData } from "./ResetData";

const PAGES: [string, string][] = [
  ["/demo", "Guided demo"],
  ["/console", "Issuer console"],
  ["/partner", "Partner portal"],
];

const THEMES: [ThemeChoice, "sun" | "auto" | "moon", string][] = [
  ["light", "sun", "Light"],
  ["system", "auto", "Match my system"],
  ["dark", "moon", "Dark"],
];

/** Light, dark, or whatever this computer is set to. The choice is remembered on this device. */
export function ThemeSwitch({ iconSize = 15 }: { iconSize?: number }) {
  const theme = useTheme();
  return (
    <div className="theme-switch" role="group" aria-label="Colour theme">
      {THEMES.map(([choice, icon, label]) => (
        <button
          key={choice}
          type="button"
          className="theme-opt"
          aria-pressed={theme === choice}
          data-tip={label}
          onClick={() => setTheme(choice)}
        >
          <Icon name={icon} size={iconSize} />
          <span className="sr-only">{label}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Whose login the top bar shows on a page: the partner on the partner's pages, staff on the issuer's.
 * The guided demo needs no login (it runs as the presenter, or as its own story), so it shows none.
 */
const whoFor = (path: string): "partner" | "staff" | null =>
  path === "/partner" || path === "/start" ? "partner" : path === "/demo" ? null : "staff";

/** For whoever presents: opens the partner's screen and the issuer's as two windows, side by side. */
export function SideBySide({ className = "btn tiny ghost" }: { className?: string }) {
  const { kit } = usePresenter();
  const [blocked, setBlocked] = useState(false);
  if (!kit || SIDE) return null;
  return (
    <span className="present">
      <button
        type="button"
        className={className}
        data-tip="Opens two windows, side by side: the partner's screen and the issuer's, each signed in. Act in one, watch the other react."
        data-tip-wide=""
        onClick={() => {
          const opened = openSideBySide(kit);
          setBlocked(!opened.partner || !opened.issuer);
        }}
      >
        <Icon name="columns" size={15} />
        Side by side
      </button>
      {blocked && (
        <span className="present-note" role="status">
          Your browser held back a window. Allow pop-ups for this site (the icon in the address bar), then press again.
          <button type="button" className="linkish" onClick={() => setBlocked(false)}>
            OK
          </button>
        </span>
      )}
    </span>
  );
}

const SIDE_WORD: Record<Side, [string, string]> = { partner: ["Partner", "Partner portal"], issuer: ["Issuer", "Issuer console"] };

/**
 * The slim bar shared by the guided demo, the issuer console and the partner portal. In a window
 * opened to be one party's screen it shows whose screen it is instead of the way to the other pages.
 */
export function Nav() {
  const { path } = useLocation();
  const coin = usePublicConfig().config?.brand.coinName;
  if (SIDE) {
    return (
      <UiScale value={1}>
        <nav className={`site-nav side side-${SIDE}`} aria-label={`${SIDE_WORD[SIDE][0]}'s screen`}>
          <Link href={SIDE_HOME[SIDE]} className="site-mark" aria-label={SIDE_WORD[SIDE][1]}>
            <Orchid size={26} />
            {coin && <span>{coin}</span>}
          </Link>
          <p className="side-who">
            <b>{SIDE_WORD[SIDE][0]}</b>
            <span>{SIDE_WORD[SIDE][1]}</span>
          </p>
          <div className="site-tools">
            <ThemeSwitch iconSize={17} />
            <AccountMenu who={SIDE === "partner" ? "partner" : "staff"} />
          </div>
        </nav>
      </UiScale>
    );
  }
  return (
    <UiScale value={1}>
      <nav className="site-nav" aria-label="Pages">
        <Link href="/" className="site-mark" aria-label="Front page">
          <Orchid size={26} />
          {coin && <span>{coin}</span>}
        </Link>
        <ul>
          {PAGES.map(([href, label]) => (
            <li key={href}>
              <Link href={href} aria-current={path === href ? "page" : undefined}>
                {label}
              </Link>
            </li>
          ))}
        </ul>
        <div className="site-tools">
          <SideBySide />
          <ResetData />
          <ThemeSwitch iconSize={17} />
          <AccountMenu who={whoFor(path)} />
        </div>
      </nav>
    </UiScale>
  );
}

/**
 * Staff login. On success the session is kept in this tab only. With the presenter kit on (a local
 * demo, or a hosted copy whose presenter typed the code) it opens with one button per staff login
 * instead, `roles` being the roles that can use the page asking.
 */
export function LoginForm({ title, why, roles, className = "" }: { title: string; why: ReactNode; roles?: string[]; className?: string }) {
  const { kit, loading, builtIn } = usePresenter();
  const [wantTyped, setTyped] = useState(false);
  const typed = !kit || wantTyped;
  // With the presenter kit this page signs in by itself: say so in one line instead of the whole card.
  const candidates = useCandidates(roles);
  const [autoFailed, setAutoFailed] = useState(false);
  const autoNow = !typed && !autoFailed && candidates.length > 0 && autoSignIn("staff");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError("Enter your username and password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await staffAuth.login(username.trim(), password);
      resumeAutoSignIn("staff");
      setStaff({ token: res.token, user: res.user, expiresAt: res.expiresAt });
    } catch (err) {
      setError(
        err instanceof ApiFailure && err.status === 401
          ? "That username and password did not match a staff login."
          : errorText(err),
      );
    } finally {
      setBusy(false);
    }
  };

  if (autoNow) return <AutoSwitch roles={roles} onFail={() => setAutoFailed(true)} />;

  return (
    <section className={`login card ${className}`.trim()} aria-labelledby="login-title">
      <Orchid size={40} />
      <h1 id="login-title">{title}</h1>
      <p className="hint">{why}</p>
      {loading && !kit && <p className="fine">Checking this browser's presenter code…</p>}
      {!typed && (
        <>
          <QuickSignIn roles={roles} />
          <button type="button" className="linkish" onClick={() => setTyped(true)}>
            Use a username and password instead
          </button>
          {builtIn ? <p className="fine">This run's logins, also printed in the terminal.</p> : <PresenterUnlock />}
        </>
      )}
      {typed && !loading && (
        <form onSubmit={submit} className="login-form">
          <label>
            Username
            <input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
          </label>
          <label>
            Password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {error && (
            <p className="alert" role="alert">
              <Icon name="stop" size={16} />
              <span>{error}</span>
            </p>
          )}
          <button className="btn primary wide" type="submit" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
          {kit && (
            <button type="button" className="linkish" onClick={() => setTyped(false)}>
              Back to one-click sign-in
            </button>
          )}
        </form>
      )}
      {typed && !loading && (
        <>
          <p className="fine">
            Signs in to the issuer at <code>{ISSUER_URL}</code>. The session lasts until you sign out or close this tab.
          </p>
          {!kit && <PresenterUnlock />}
        </>
      )}
    </section>
  );
}

/** Shown while a page that needs the issuer cannot reach it yet. */
export function Waiting({ offline, what, refused = null }: { offline: boolean; what: string; refused?: string | null }) {
  if (refused) {
    return (
      <div className="page-waiting">
        <Orchid size={56} />
        <h1>The issuer refused this page</h1>
        <p>
          It answered at <code>{ISSUER_URL}</code> but did not accept this page's credentials: {refused}
        </p>
        <p className="fine">This page tries again every few seconds.</p>
      </div>
    );
  }
  return (
    <div className="page-waiting">
      <Orchid size={56} />
      <h1>{offline ? "Cannot reach the issuer service" : "Connecting"}</h1>
      <p>
        {offline ? (
          <>
            Nothing is answering at <code>{ISSUER_URL}</code>. When the issuer is running this page connects by itself.
          </>
        ) : (
          what
        )}
      </p>
    </div>
  );
}
