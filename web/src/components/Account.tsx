import { useEffect, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode } from "react";
import type { StaffUser } from "../../../shared/api-v1";
import { errorText, issuerApi, partnerApi } from "../api";
import { mask } from "../format";
import { lockPresenter, pauseAutoSignIn, presenterSignIn, unlockPresenter, usePresenter, usePresenterOffered } from "../presenter";
import { clearStaff, setPartnerKey, usePartnerKey, useStaff } from "../session";
import { Icon, type GlyphName } from "./Glyphs";

/*
 * Who is signed in, and for whoever presents the demo one click to be someone else.
 *
 * The one-click logins come from the presenter kit (presenter.ts): one code instead of every
 * password. Signing in that way opens an ordinary staff session, so the roles and the name on every
 * approval are exactly what a typed password gives. A local `npm run demo` has the code built in; on
 * a hosted copy the presenter types it once. Without it the switching parts do not show.
 */

/* ───────────── Roles, said the same way everywhere ───────────── */

const ROLE: Record<string, { title: string; can: string; icon: GlyphName }> = {
  treasury: { title: "Treasury officer", can: "Approves payments", icon: "bank" },
  compliance: { title: "Compliance officer", can: "Approves payments", icon: "shield" },
  admin: { title: "Admin", can: "Partners, controls and keys", icon: "keys" },
};
const main = (roles: string[]) => roles.find((r) => ROLE[r]) ?? roles[0] ?? "";

export const roleTitle = (roles: string[]) => roles.map((r) => ROLE[r]?.title ?? r).join(" and ") || "No role";
export const roleCan = (roles: string[]) => [...new Set(roles.map((r) => ROLE[r]?.can ?? r))].join(" · ");

/** A round badge in the role's own colour, with its icon: the bank, the shield, the key. */
export function RoleBadge({ roles, size = 28 }: { roles: string[]; size?: number }) {
  const role = main(roles);
  return (
    <span className={`role-badge r-${role}`} style={{ width: size, height: size }} aria-hidden="true">
      <Icon name={ROLE[role]?.icon ?? "user"} size={Math.round(size * 0.52)} />
    </span>
  );
}

/** A company's initials, "TP" for Tidewell Payments Pte. Ltd. */
const initials = (name: string) =>
  name
    .replace(/\b(pte|ltd|llc|inc|plc|limited|co)\b\.?/gi, "")
    .split(/\s+/)
    .filter((w) => /^[A-Za-z0-9]/.test(w))
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");

/** A company's name without "Pte. Ltd." and the like, for tight spaces. */
export const shortName = (name: string) => name.replace(/[\s,]+(pte\.?\s*)?(ltd|limited|llc|inc|plc)\.?$/i, "").trim() || name;

/** The partner's badge: its initials, in the partner colour. */
export function PartnerBadge({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span className="role-badge r-partner" style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.38)) }} aria-hidden="true">
      {initials(name) || "P"}
    </span>
  );
}

/* ───────────── Signing in and out ───────────── */

export async function signOut(token: string) {
  pauseAutoSignIn("staff"); // signed out on purpose: this tab does not sign straight back in
  try {
    await issuerApi({ kind: "staff", token }).logout();
  } catch {
    /* the session ends here either way */
  }
  clearStaff();
}

/** `run(login)` signs in as it; `busy` is the username on its way in. */
export function useSignInAs() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (login: StaffUser, after?: () => void) => {
    setBusy(login.username);
    setError(null);
    try {
      await presenterSignIn(login.username);
      after?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, run };
}

/** The logins that could use a page asking for `roles`, other than the one signed in now. */
export function useCandidates(roles?: string[]): StaffUser[] {
  const staff = useStaff();
  const { kit } = usePresenter();
  return (kit?.logins ?? []).filter((l) => (!roles || l.roles.some((r) => roles.includes(r))) && l.username !== staff?.user.username);
}

/**
 * What a sign-in page shows while it signs in by itself (presenter kit, auto sign-in on): one quiet
 * line saying who it is switching to, instead of the whole sign-in card flashing up and away. If the
 * sign-in fails, `onFail` hands back to the full card, with its buttons and the reason.
 */
export function AutoSwitch({ roles, onFail }: { roles?: string[]; onFail: (error: string) => void }) {
  const staff = useStaff();
  const [login] = useCandidates(roles);
  const { error, run } = useSignInAs();
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !login) return;
    started.current = true;
    void run(login);
  }, [login?.username]);
  useEffect(() => {
    if (error) onFail(error);
  }, [error]);
  if (!login) return null;
  return (
    <div className="auto-switch" role="status">
      <RoleBadge roles={login.roles} size={30} />
      <span>
        {staff ? "Switching to" : "Signing in as"} <b>{roleTitle(login.roles)}</b>
        <small>{roleCan(login.roles)}</small>
      </span>
      <i className="auto-switch-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </i>
    </div>
  );
}

/* ───────────── The pieces ───────────── */

/**
 * The sign-in page's buttons: one per login that can use the page asking, `roles` being the roles that
 * can. Signed in already, they switch. (Signing in without the click is AutoSwitch's.)
 */
export function QuickSignIn({ roles }: { roles?: string[] }) {
  const staff = useStaff();
  const { busy, error, run } = useSignInAs();
  const logins = useCandidates(roles);

  return (
    <div className="quick-in">
      <p className="quick-label">{staff ? "Switch to" : "Sign in as"}</p>
      <ul>
        {logins.map((l, i) => (
          <li key={l.username}>
            <button type="button" className="quick-who" onClick={() => void run(l)} disabled={busy !== null} autoFocus={i === 0}>
              <RoleBadge roles={l.roles} size={34} />
              <span>
                <b>{roleTitle(l.roles)}</b>
                <small>{busy === l.username ? "Signing in…" : roleCan(l.roles)}</small>
              </span>
              <Icon name="arrow" size={14} />
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="alert" role="alert">
          <Icon name="stop" size={16} />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}

/**
 * Buttons that switch to each login that could do what is needed, e.g. give an approval still missing.
 * `onPick` runs before the switch, since the page under it remounts as the new login.
 */
export function SwitchTo({ logins, onPick }: { logins: StaffUser[]; onPick?: (login: StaffUser) => void }) {
  const { busy, error, run } = useSignInAs();
  if (logins.length === 0) return null;
  return (
    <div className="switch-to">
      {logins.map((l, i) => (
        <button
          key={l.username}
          type="button"
          className={i === 0 ? "btn primary" : "btn"}
          onClick={() => {
            onPick?.(l);
            void run(l);
          }}
          disabled={busy !== null}
        >
          <Icon name={ROLE[main(l.roles)]?.icon ?? "user"} size={16} />
          {busy === l.username ? "Switching…" : `Switch to ${roleTitle(l.roles)}`}
        </button>
      ))}
      {error && <span className="switch-error">{error}</span>}
    </div>
  );
}

/**
 * For a hosted copy: the presenter code's field, shown under a sign-in form when the issuer has a
 * presenter kit and this browser has not unlocked it; and once it has, the way to turn it off.
 */
export function PresenterUnlock() {
  const offered = usePresenterOffered();
  const { kit, builtIn } = usePresenter();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (kit && !builtIn) {
    return (
      <p className="fine presenter-on">
        One-click sign-in is on in this browser.{" "}
        <button type="button" className="linkish" onClick={lockPresenter}>
          Turn off
        </button>
      </p>
    );
  }
  if (!offered) return null;
  if (!open) {
    return (
      <button type="button" className="linkish" onClick={() => setOpen(true)}>
        Presenting? Use the presenter code
      </button>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await unlockPresenter(code);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="presenter-unlock">
      <label>
        Presenter code
        <span className="key-row">
          <input
            type="password"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              void submit();
            }}
            autoComplete="off"
            spellCheck={false}
            className="mono-input"
            autoFocus
          />
          <button type="button" className="btn small" onClick={() => void submit()} disabled={busy}>
            {busy ? "Checking…" : "Unlock"}
          </button>
        </span>
      </label>
      {error && (
        <p className="alert" role="alert">
          <Icon name="stop" size={16} />
          <span>{error}</span>
        </p>
      )}
      <p className="fine">One code for whoever presents: it turns on one-click sign-in in this browser.</p>
    </div>
  );
}

/**
 * The top bar's account corner, the same for staff and partners: a badge and a short name, opening a
 * menu with who is signed in, anything extra (the logins to switch to, on a local demo), and signing out.
 */
function Corner({
  badge,
  bigBadge,
  label,
  name,
  sub,
  children,
  onSignOut,
  signOutNote,
}: {
  badge: ReactNode;
  bigBadge: ReactNode;
  label: string;
  name: string;
  sub: ReactNode;
  children?: (close: () => void) => ReactNode;
  onSignOut: () => void;
  signOutNote?: string;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  // Up and down move between the menu's items.
  const arrows = (e: KeyEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className="acct" ref={box}>
      <button
        ref={trigger}
        type="button"
        className="acct-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Signed in as ${name}. Account menu`}
        onClick={() => setOpen((v) => !v)}
      >
        {badge}
        <span className="acct-role">{label}</span>
        <Icon name="chevron" size={14} />
      </button>

      {open && (
        <div className="acct-pop" role="menu" aria-label="Account" onKeyDown={arrows}>
          <div className="acct-me">
            {bigBadge}
            <span>
              <small>Signed in as</small>
              <b>{name}</b>
              <small>{sub}</small>
            </span>
          </div>
          {children?.(() => setOpen(false))}
          <div className="acct-group">
            <button type="button" role="menuitem" className="acct-item out" onClick={onSignOut}>
              <span className="acct-out-icon">
                <Icon name="logout" size={15} />
              </span>
              <span>
                <b>Sign out</b>
                {signOutNote && <small>{signOutNote}</small>}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The staff member signed in, and on a local demo the other logins, one click away. */
function StaffAccount() {
  const staff = useStaff();
  const { kit } = usePresenter();
  const { busy, error, run } = useSignInAs();
  if (!staff) return null;
  const { user } = staff;
  const others = (kit?.logins ?? []).filter((l) => l.username !== user.username);

  return (
    <Corner
      badge={<RoleBadge roles={user.roles} size={26} />}
      bigBadge={<RoleBadge roles={user.roles} size={38} />}
      label={roleTitle(user.roles)}
      name={user.displayName}
      sub={roleTitle(user.roles)}
      onSignOut={() => void signOut(staff.token)}
    >
      {(close) =>
        others.length > 0 && (
          <div className="acct-group">
            <p className="quick-label">Switch to</p>
            {others.map((l) => (
              <button
                key={l.username}
                type="button"
                role="menuitem"
                className="acct-item"
                disabled={busy !== null}
                onClick={() => void run(l, close)}
              >
                <RoleBadge roles={l.roles} size={30} />
                <span>
                  <b>{roleTitle(l.roles)}</b>
                  <small>{busy === l.username ? "Switching…" : roleCan(l.roles)}</small>
                </span>
              </button>
            ))}
            {error && <p className="switch-error">{error}</p>}
          </div>
        )
      }
    </Corner>
  );
}

/** The partner whose API key this tab holds. The key is checked once, for the name. */
function PartnerAccount({ apiKey }: { apiKey: string }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    partnerApi(apiKey)
      .partner()
      .then(({ partner }) => !cancelled && setName(partner.name))
      .catch(() => !cancelled && setName(null));
    return () => {
      cancelled = true;
    };
  }, [apiKey]);
  if (!name) return null;

  return (
    <Corner
      badge={<PartnerBadge name={name} size={26} />}
      bigBadge={<PartnerBadge name={name} size={38} />}
      label={shortName(name)}
      name={name}
      sub={
        <>
          Partner · key <span className="mono">{mask(apiKey)}</span>
        </>
      }
      onSignOut={() => {
        pauseAutoSignIn("partner"); // signed out on purpose: this tab does not sign straight back in
        setPartnerKey(null);
      }}
      signOutNote="Forgets the key in this tab"
    />
  );
}

/**
 * Who is signed in, top right: `who` says which of the two a page shows. One tab can hold both a staff
 * login and a partner key, and each page shows its own.
 */
export function AccountMenu({ who }: { who: "partner" | "staff" | null }) {
  const apiKey = usePartnerKey();
  if (who === "partner") return apiKey ? <PartnerAccount key={apiKey} apiKey={apiKey} /> : null;
  return who === "staff" ? <StaffAccount /> : null;
}
