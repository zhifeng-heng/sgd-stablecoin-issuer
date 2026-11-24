import { useState, type FormEvent, type ReactNode } from "react";
import { ApiFailure, errorText, issuerApi, staffAuth, ISSUER_URL } from "../api";
import { Link, useLocation } from "../router";
import { clearStaff, setStaff, setTheme, useStaff, useTheme, type ThemeChoice } from "../session";
import { usePublicConfig } from "../useFlow";
import { Icon, Orchid, UiScale } from "./Glyphs";
import { ResetData } from "./ResetData";

const PAGES: [string, string][] = [
  ["/demo", "Guided demo"],
  ["/console", "Issuer console"],
  ["/partner", "Partner portal"],
];

const ROLE_WORD: Record<string, string> = { treasury: "Treasury", compliance: "Compliance", admin: "Admin" };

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
          title={label}
          onClick={() => setTheme(choice)}
        >
          <Icon name={icon} size={iconSize} />
          <span className="sr-only">{label}</span>
        </button>
      ))}
    </div>
  );
}

/** The slim bar shared by the guided demo, the issuer console and the partner portal. */
export function Nav() {
  const { path } = useLocation();
  const staff = useStaff();
  const coin = usePublicConfig().config?.brand.coinName;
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
          <ResetData />
          <ThemeSwitch iconSize={17} />
          {staff && (
            <div className="site-user">
              <span>
                <Icon name="user" size={15} />
                <b>{staff.user.displayName}</b>
                <small>{staff.user.roles.map((r) => ROLE_WORD[r] ?? r).join(" · ")}</small>
              </span>
              <button type="button" className="btn tiny ghost" onClick={() => void signOut(staff.token)}>
                <Icon name="logout" size={14} />
                Sign out
              </button>
            </div>
          )}
        </div>
      </nav>
    </UiScale>
  );
}

export async function signOut(token: string) {
  try {
    await issuerApi({ kind: "staff", token }).logout();
  } catch {
    /* the session ends here either way */
  }
  clearStaff();
}

/** Staff login. On success the session is kept in this tab only. */
export function LoginForm({ title, why }: { title: string; why: ReactNode }) {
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

  return (
    <section className="login card" aria-labelledby="login-title">
      <Orchid size={40} />
      <h1 id="login-title">{title}</h1>
      <p className="hint">{why}</p>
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
      </form>
      <p className="fine">
        Signs in to the issuer at <code>{ISSUER_URL}</code>. The session lasts until you sign out or close this tab.
      </p>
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
