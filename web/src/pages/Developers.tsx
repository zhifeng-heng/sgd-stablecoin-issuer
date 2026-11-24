import { useEffect, useState, type FormEvent } from "react";
import { DocsLink } from "../components/DocsLink";
import { ApiFailure, RESET_URL, errorText, fetchDemoPartner, loadDemoData, partnerApi } from "../api";
import { adoptDemoPartner } from "../demoData";
import { mask } from "../format";
import { Link, navigate, useLocation } from "../router";
import { setPartnerKey, usePartnerKey } from "../session";
import { usePublicConfig } from "../useFlow";
import { Icon } from "../components/Glyphs";
import { Nav } from "../components/Nav";
import { Alert } from "../components/ui";
import { Hooks, Requests } from "./developers/Hooks";
import { Overview, PartnerCard } from "./developers/Overview";
import { Quickstart } from "./developers/Quickstart";
import { TryIt } from "./developers/TryIt";
import { usePartner } from "./developers/usePartner";

function KeyEntry() {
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
    <section className="card key-entry" aria-labelledby="key-title">
      <Icon name="keys" size={28} />
      <h2 id="key-title">Paste your API key</h2>
      <p className="hint">
        The page reads your partner account with it: wallets, balances, mints, redemptions, webhooks and your own request
        log. It is kept in this tab only and sent nowhere but the issuer.
      </p>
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
            />
            <button type="button" className="btn ghost small" onClick={() => setShow((v) => !v)} aria-pressed={show}>
              {show ? "Hide" : "Show"}
            </button>
          </span>
        </label>
        {error && <Alert text={error} />}
        <button className="btn primary" type="submit" disabled={busy}>
          {busy ? "Checking…" : "Open my account"}
        </button>
      </form>
      <p className="fine">
        No key yet? <Link href="/start">Start here</Link> to see how to get your invitation.
      </p>
      <DemoPartnerButton />
    </section>
  );
}

/**
 * On a demo running on this computer, a way in without a key: sign in as the demo partner, loading
 * demo data first if there is none since the last reset. Renders nothing anywhere else.
 */
function DemoPartnerButton() {
  const [phase, setPhase] = useState<"idle" | "checking" | "loading">("idle");
  const [error, setError] = useState<string | null>(null);
  if (!RESET_URL) return null;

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
    <div className="demo-partner">
      <p className="demo-partner-or">
        <span>or, on this demo</span>
      </p>
      <button type="button" className="btn big demo-partner-btn" onClick={() => void use()} disabled={phase !== "idle"}>
        <Icon name="spark" size={17} />
        {phase === "loading" ? "Loading demo data…" : phase === "checking" ? "Signing in…" : "Use the demo partner"}
      </button>
      <p className="fine">
        {phase === "loading"
          ? "Creating Kallang Trading Pte Ltd and running its first four payments on the chain. About 15 seconds."
          : "Kallang Trading Pte Ltd, with a wallet, a test bank account and four real payments, one waiting for your approval. Made for you if it is not there yet."}
      </p>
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
    navigate(next === "try" ? "/developers" : `/developers?tab=${next}`, { replace: true });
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
      <div className="dev-top">
        <PartnerCard partner={load.data.partner} />
        <aside className="card dev-key">
          <h3>Signed in with</h3>
          <p className="mono">{mask(apiKey)}</p>
          <p className="fine">
            <span className={`live ${load.link}`}>
              <i aria-hidden="true" />
              {load.link === "live" ? "Live updates on" : "Live updates reconnecting"}
            </span>
          </p>
          <div className="actions">
            <button className="btn ghost small" onClick={() => setPartnerKey(null)}>
              <Icon name="logout" size={14} />
              Forget this key
            </button>
            <DocsLink className="btn ghost small">
              API docs <Icon name="link" size={13} />
            </DocsLink>
          </div>
        </aside>
      </div>

      <div className="tabs wide" role="tablist" aria-label="Partner portal">
        {TABS.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "on" : ""} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "overview" && <Overview data={load.data} symbol={config?.token.symbol ?? ""} />}
      {tab === "quickstart" && <Quickstart partner={load.data.partner} apiKey={apiKey} config={config} />}
      {tab === "try" && <TryIt load={load} config={config} />}
      {tab === "webhooks" && <Hooks load={load} />}
      {tab === "requests" && <Requests load={load} />}
    </>
  );
}

export function DevelopersPage() {
  const apiKey = usePartnerKey();
  const { config } = usePublicConfig();
  useEffect(() => {
    document.title = "Partner portal";
  }, []);

  return (
    <div className="app">
      <Nav />
      <header className="page-head">
        <h1>Partner portal</h1>
        <p className="lead">
          Try the {config?.brand.coinName ?? "Vanda"} Singapore-dollar coin: turn test dollars into coins and back, and
          watch every step live.
        </p>
        <div className="page-links">
          <DocsLink>
            API reference <Icon name="link" size={13} />
          </DocsLink>
          <p className="fine">
            For engineers: a REST API with idempotent writes, signed webhooks and a live tracker for every flow.
            {config && (
              <>
                {" "}
                {config.chain.name}, chain id {config.chain.id}, token <span className="mono">{config.token.address}</span>.
              </>
            )}
          </p>
        </div>
      </header>
      <main className="dev">{apiKey ? <Portal key={apiKey} apiKey={apiKey} /> : <KeyEntry />}</main>
    </div>
  );
}
