import { useEffect, useState, type FormEvent } from "react";
import { DocsLink } from "../components/DocsLink";
import { ApiFailure, RESET_URL, errorText, fetchDemoPartner, loadDemoData, partnerApi } from "../api";
import { adoptDemoPartner } from "../demoData";
import { mask } from "../format";
import { Link, navigate, useLocation } from "../router";
import { setPartnerKey, usePartnerKey } from "../session";
import { usePublicConfig } from "../useFlow";
import { PartnerBadge, shortName } from "../components/Account";
import { Icon, Orchid, type GlyphName } from "../components/Glyphs";
import { Nav } from "../components/Nav";
import { Alert, CopyButton, WalletPill } from "../components/ui";
import { Hooks, Requests } from "./partner/Hooks";
import { OwnBankLabel, Overview, PartnerCard, PayInLabel } from "./partner/Overview";
import { Quickstart } from "./partner/Quickstart";
import { TryIt } from "./partner/TryIt";
import { usePartner } from "./partner/usePartner";

/**
 * Signing in to the partner portal, laid out like the issuer console's sign-in: on a demo running on
 * this computer, one click as the demo partner with the API key a link away; anywhere else, the key.
 */
function KeyEntry() {
  const oneClick = Boolean(RESET_URL);
  const [typed, setTyped] = useState(!oneClick);
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = key.trim();
    if (!value) return setError("Paste the API key you were given.");
    setBusy(true);
    setError(null);
    try {
      await partnerApi(value).partner();
      setPartnerKey(value);
    } catch (err) {
      setError(
        err instanceof ApiFailure && (err.status === 401 || err.status === 403)
          ? "The issuer does not recognise that key. It may have been rotated; ask the issuer's administrator for a new one."
          : errorText(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card login key-entry" aria-labelledby="key-title">
      <Orchid size={40} />
      <h1 id="key-title">Sign in to the partner portal</h1>
      <p className="hint">Partners sign in with the API key the issuer gave them. It stays in this tab and goes nowhere but the issuer.</p>
      {!typed && (
        <>
          <DemoPartnerSignIn />
          <button type="button" className="linkish" onClick={() => setTyped(true)}>
            Use an API key instead
          </button>
        </>
      )}
      {typed && (
        <form onSubmit={submit} className="key-form">
          <label>
            API key
            <span className="key-row">
              <input
                type={show ? "text" : "password"}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="vsk_test_…"
                autoComplete="off"
                spellCheck={false}
                className="mono-input"
                autoFocus={oneClick}
              />
              <button type="button" className="btn ghost small" onClick={() => setShow((v) => !v)} aria-pressed={show}>
                {show ? "Hide" : "Show"}
              </button>
            </span>
          </label>
          {error && <Alert text={error} />}
          <button className="btn primary wide" type="submit" disabled={busy}>
            {busy ? "Checking…" : "Sign in"}
          </button>
          {oneClick && (
            <button type="button" className="linkish" onClick={() => setTyped(false)}>
              Back to one-click sign-in
            </button>
          )}
        </form>
      )}
      <p className="fine">
        No key yet? <Link href="/start">Start here</Link> to see how to get your invitation.
      </p>
    </section>
  );
}

/** The demo partner's name; scripts/demo-data.mjs (DEMO_PARTNER_NAME) creates it. */
const DEMO_PARTNER = "Tidewell Payments Pte. Ltd.";

/** What a partner finds once signed in, one line per tab: the page's purpose, said before the key is asked for. */
const INSIDE: [GlyphName, string, string][] = [
  ["spark", "Try it", "Five buttons, from a new wallet to cash back. No code needed."],
  ["eye", "Overview", "Your wallets, balances and every payment, each with a live tracker."],
  ["code", "Quickstart", "Ready-to-run requests with your own key and account filled in."],
  ["bell", "Webhooks", "Signed notices of every step, sent to your own system."],
  ["book", "Request log", "Every call you have made, failures included."],
];

function Inside() {
  return (
    <aside className="card portal-inside" aria-labelledby="inside-title">
      <h2 id="inside-title">What's inside</h2>
      <ul>
        {INSIDE.map(([icon, title, line]) => (
          <li key={title}>
            <span className="inside-icon" aria-hidden="true">
              <Icon name={icon} size={16} />
            </span>
            <span>
              <b>{title}</b>
              <small>{line}</small>
            </span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

/**
 * On a demo running on this computer, a way in without a key: sign in as the demo partner, loading
 * demo data first if there is none since the last reset. The same one-click card as the issuer
 * console's staff logins.
 */
function DemoPartnerSignIn() {
  const [phase, setPhase] = useState<"idle" | "checking" | "loading">("idle");
  const [error, setError] = useState<string | null>(null);

  const use = async () => {
    setError(null);
    setPhase("checking");
    try {
      let partner = await fetchDemoPartner();
      if (!partner) {
        setPhase("loading");
        partner = await loadDemoData();
      }
      adoptDemoPartner(partner);
    } catch (e) {
      setError(errorText(e));
      setPhase("idle");
    }
  };

  return (
    <div className="quick-in">
      <p className="quick-label">Sign in as</p>
      <button type="button" className="quick-who" onClick={() => void use()} disabled={phase !== "idle"} autoFocus>
        <PartnerBadge name={DEMO_PARTNER} size={34} />
        <span>
          <b>{shortName(DEMO_PARTNER)}</b>
          <small>
            {phase === "loading" ? "Loading demo data, about 15 seconds…" : phase === "checking" ? "Signing in…" : "The demo partner, with four real payments"}
          </small>
        </span>
        <Icon name="arrow" size={14} />
      </button>
      {error && <Alert text={error} />}
    </div>
  );
}

type Tab = "overview" | "quickstart" | "try" | "webhooks" | "requests";

const TABS: [Tab, string][] = [
  ["try", "Try it"],
  ["overview", "Overview"],
  ["quickstart", "Quickstart"],
  ["webhooks", "Webhooks"],
  ["requests", "Request log"],
];

function Portal({ apiKey }: { apiKey: string }) {
  const load = usePartner(apiKey);
  const { config } = usePublicConfig();
  const { search } = useLocation();
  const asked = search.get("tab") as Tab | null;
  // Try it first: the five buttons are the quickest way to see the whole thing work.
  const [tab, setTabState] = useState<Tab>(asked && TABS.some(([k]) => k === asked) ? asked : "try");
  const setTab = (next: Tab) => {
    setTabState(next);
    navigate(next === "try" ? "/partner" : `/partner?tab=${next}`, { replace: true });
  };

  if (load.problem === "unauthorized") {
    return (
      <section className="card key-entry">
        <Icon name="stop" size={28} />
        <h2>This key no longer works</h2>
        <p className="hint">It may have been rotated by the issuer. Paste the new one to continue.</p>
        <button className="btn primary" onClick={() => setPartnerKey(null)}>
          Enter a new key
        </button>
      </section>
    );
  }
  if (!load.data) {
    return (
      <p className="empty pad">
        {load.problem === "offline" ? "Cannot reach the issuer. This page keeps trying." : "Loading your partner account…"}
      </p>
    );
  }

  return (
    <>
      {/* One slim bar for who you are signed in as; the full account details live in Overview. */}
      <section className="card account-bar" aria-label="Your account">
        <div className="ab-who">
          <h1>{load.data.partner.name}</h1>
          <WalletPill status={load.data.partner.status} />
        </div>
        <dl className="ab-facts">
          <div>
            <dt>
              <PayInLabel />
            </dt>
            <dd className="mono">
              {load.data.partner.bank.standingVirtualAccountNumber ?? "none"}
              {load.data.partner.bank.standingVirtualAccountNumber && (
                <CopyButton text={load.data.partner.bank.standingVirtualAccountNumber} what="pay-in number" label="" />
              )}
            </dd>
          </div>
          <div>
            <dt>
              <OwnBankLabel />
            </dt>
            <dd className="mono">{load.data.partner.bank.accountId}</dd>
          </div>
          <div>
            <dt>API key</dt>
            <dd className="mono">{mask(apiKey)}</dd>
          </div>
        </dl>
        <div className="ab-end">
          <span className={`live ${load.link}`}>
            <i aria-hidden="true" />
            {load.link === "live" ? "Live" : "Reconnecting"}
          </span>
          <DocsLink className="btn small">
            API reference <Icon name="link" size={13} />
          </DocsLink>
        </div>
      </section>

      <div className="tabs wide" role="tablist" aria-label="Partner portal">
        {TABS.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "on" : ""} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <>
          <PartnerCard partner={load.data.partner} />
          <Overview data={load.data} symbol={config?.token.symbol ?? ""} />
        </>
      )}
      {tab === "quickstart" && <Quickstart partner={load.data.partner} apiKey={apiKey} config={config} />}
      {tab === "try" && <TryIt load={load} config={config} />}
      {tab === "webhooks" && <Hooks load={load} />}
      {tab === "requests" && <Requests load={load} />}
    </>
  );
}

export function PartnerPage() {
  const apiKey = usePartnerKey();
  const { config } = usePublicConfig();
  useEffect(() => {
    document.title = "Partner portal";
  }, []);

  return (
    <div className="app">
      <Nav />
      {!apiKey && (
      <header className="page-head portal-head">
        <div>
          <h1>Partner portal</h1>
          <p className="lead">
            Try the {config?.brand.coinName ?? "Vanda"} Singapore-dollar coin: turn test dollars into coins and back, and
            watch every step live.
          </p>
        </div>
        <DocsLink className="btn">
          <Icon name="code" size={15} />
          API reference
          <Icon name="link" size={13} />
        </DocsLink>
      </header>
      )}
      <main className="dev">
        {apiKey ? (
          <Portal key={apiKey} apiKey={apiKey} />
        ) : (
          <div className="portal-welcome">
            <KeyEntry />
            <Inside />
          </div>
        )}
      </main>
    </div>
  );
}
