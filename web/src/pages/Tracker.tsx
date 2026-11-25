import { useEffect, useMemo, useState } from "react";
import type { FlowView, PublicConfig } from "../../../shared/api-v1";
import { PRESENTER_MODE } from "../api";
import { navigate, useLocation } from "../router";
import { useFlow, useNow, usePublicConfig, type FlowProblem } from "../useFlow";
import type { Link } from "../useDemo";
import { amount, between, duration, proseText, sgd, short, stamp, stopwatch } from "../format";
import { readBalanceCents } from "../wallet";
import { Icon, Orchid, UiScale } from "../components/Glyphs";
import { Prose, statusWords } from "../components/ui";
import { FlowLine, STOPPED, targetIndex } from "./tracker/FlowLine";
import { SwimLane } from "./tracker/SwimLane";
import { DepositPanel, RequestCard, Webhooks } from "./tracker/Panels";

/* ───────────── The one big sentence ───────────── */

/** What the issuer is doing right now, in a few words, by step. The station box keeps the detail. */
const WORKING: Record<string, string> = {
  requested: "Request received",
  funds: "Checking the bank's notice",
  checks: "Running the automatic checks",
  approval: "Recording the approval",
  attestation: "Posting proof of cash on-chain",
  mint: "Creating the coins on-chain",
  delivered: "Balancing the books",
  collect: "Collecting the coins from the wallet",
  burn: "Destroying the coins on-chain",
  payout: "Paying out from the trust account",
  settled: "Updating the proof of cash",
};

const NUMBER_WORD = ["no", "one", "two", "three", "four"];

interface Headline {
  text: string;
  /** Why, in one sentence, when the step says. */
  why?: string;
  tone: "done" | "wait" | "active" | "fail";
  /** On the local demo, where the presenter is also the officer: the console page that moves it on. */
  act?: { href: string; label: string };
}

/** "Two different officers (0 of 2 approved so far), because S$50,000.00 is above S$10,000.00." → the reason. */
function because(text: string | null | undefined): string | null {
  const m = /\bbecause\s+(.+?)\.?$/i.exec(proseText(text ?? ""));
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : null;
}

/** One short line for the big banner, and the reason under it. */
function headline(view: FlowView): Headline {
  const sym = view.token.symbol;
  const step = view.steps[targetIndex(view.steps)];
  if (view.status === "completed") {
    return view.kind === "issuance"
      ? { text: `Done: ${amount(view.amountCents)} ${sym} delivered to ${short(view.walletAddress)}`, tone: "done" }
      : { text: `Done: ${sgd(view.amountCents)} paid to ${view.partner.name}`, tone: "done" };
  }
  if (STOPPED.has(view.status) || step?.state === "failed") {
    const [word] = statusWords(view.kind, view.status);
    // The first clause of the reason ("Rejected by Treasury officer (Ann Lee)"); the panel below says the rest.
    const reason = proseText(view.failureReason ?? step?.detail ?? "").split(/:\s|\.\s|\.$/)[0].trim();
    if (!reason) return { text: word, tone: "fail" };
    return { text: reason.toLowerCase().startsWith(word.toLowerCase()) ? reason : `${word}: ${reason}`, tone: "fail" };
  }
  if (!step) return { text: "Starting", tone: "active" };
  if (step.state === "waiting") {
    if (step.key === "funds") return { text: `Waiting for ${sgd(view.amountCents)} to arrive at the bank`, tone: "wait" };
    if (step.key === "approval") {
      const count = /(\d+) of (\d+)/.exec(`${step.detail ?? ""} ${step.waitingFor ?? ""}`);
      const reason = because(step.waitingFor);
      const act = PRESENTER_MODE ? { href: "/console?tab=approvals", label: "Approve in the issuer console" } : undefined;
      if (view.kind === "redemption") {
        return { text: "Waiting for the treasury officer to approve", why: reason ? `${reason}.` : undefined, tone: "wait", act };
      }
      if (count) {
        const need = Number(count[2]);
        const who = need === 1 ? "an officer" : `${NUMBER_WORD[need] ?? need} officers`;
        const limit = need === 1 ? "the most the written policy approves by itself" : "the most one officer may approve alone";
        return {
          text: `Waiting for ${who} to approve (${count[1]} of ${need})`,
          why: reason ? `${reason}, ${limit}.` : undefined,
          tone: "wait",
          act,
        };
      }
      return { text: "Waiting for an officer to approve", why: reason ? `${reason}.` : undefined, tone: "wait", act };
    }
    return { text: `Waiting: ${step.title}`, tone: "wait" };
  }
  if (step.state === "active") return { text: WORKING[step.key] ?? step.title, tone: "active" };
  return { text: `Next: ${step.title}`, tone: "active" };
}

/* ───────────── Ends: a restrained moment for completion, a clear one for a stop ───────────── */

function Completion({ view, config }: { view: FlowView; config: PublicConfig | null }) {
  const took = between(view.createdAt, view.completedAt);
  const [held, setHeld] = useState<number | null>(null);
  const issuance = view.kind === "issuance";

  // A second opinion: this browser reads the wallet from the chain itself, not through the issuer.
  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    readBalanceCents(config, view.walletAddress)
      .then((v) => !cancelled && setHeld(v))
      .catch(() => !cancelled && setHeld(null));
    return () => {
      cancelled = true;
    };
  }, [config, view.walletAddress, view.lastSeq]);

  const block = view.steps.find((s) => s.key === (issuance ? "mint" : "burn"))?.refs.find((r) => r.kind === "block");

  return (
    <section className="card ending done" aria-label="Complete">
      <span className="ending-mark" aria-hidden="true">
        <Orchid size={30} className="on-fill" />
      </span>
      <div>
        <h2>Complete{took !== null ? ` in ${duration(took)}` : ""}</h2>
        <p>
          {issuance
            ? `${sgd(view.amountCents)} received, ${amount(view.amountCents)} ${view.token.symbol} created${block ? ` (${block.label.toLowerCase()})` : ""} and delivered to ${short(view.walletAddress)}.`
            : `${amount(view.amountCents)} ${view.token.symbol} destroyed${block ? ` (${block.label.toLowerCase()})` : ""} and ${sgd(view.amountCents)} paid to ${view.partner.name}'s bank account.`}
        </p>
        {held !== null && config && (
          <p className="fine">
            <Icon name="eye" size={14} /> Read from {config.chain.name} by this browser just now: wallet{" "}
            {short(view.walletAddress)} holds {amount(held)} {view.token.symbol}.
          </p>
        )}
      </div>
    </section>
  );
}

/** What a step's detail adds beyond the failure reason already shown above it. */
function afterReason(detail: string, reason: string): string {
  if (detail === reason) return "";
  const at = detail.indexOf(reason.replace(/\.+$/, ""));
  if (at === -1) return detail;
  return detail.slice(at + reason.replace(/\.+$/, "").length).replace(/^[.\s]+/, "");
}

function Stopped({ view }: { view: FlowView }) {
  const [word] = statusWords(view.kind, view.status);
  const failed = view.steps.find((s) => s.state === "failed");
  return (
    <section className="card ending fail" role="alert">
      <span className="ending-mark" aria-hidden="true">
        <Icon name="cross" size={24} />
      </span>
      <div>
        <h2>{word}</h2>
        <p>
          <Prose text={view.failureReason ?? failed?.detail ?? "The flow stopped before it finished."} />
        </p>
        {failed && (
          <p className="fine">
            Stopped at: {failed.title}
            {failed.finishedAt ? `, ${stamp(failed.finishedAt)}` : ""}.{" "}
            {failed.detail && view.failureReason ? <Prose text={afterReason(failed.detail, view.failureReason)} /> : ""}
          </p>
        )}
      </div>
    </section>
  );
}

/* ───────────── Designed states before there is a flow to show ───────────── */

const PROBLEM: Record<Exclude<FlowProblem, null>, { title: string; text: string }> = {
  missing_token: {
    title: "This tracking link is incomplete",
    text: "A tracking link carries its own access code after ?t=. Copy the whole trackingUrl from the API response and open it again.",
  },
  not_found: {
    title: "No flow with this id",
    text: "The issuer does not know this flow. The link may come from an earlier run of the demo, which starts from zero each time.",
  },
  forbidden: {
    title: "This link's access code does not match",
    text: "The id is right but the code after ?t= is not. Copy the whole trackingUrl again.",
  },
  offline: {
    title: "Cannot reach the issuer",
    text: "The tracker reads everything live from the issuer and it is not answering. This page keeps trying by itself.",
  },
};

function TopBar({ coin, symbol, link, tech, onTech }: { coin: string; symbol: string | null; link: Link | null; tech: boolean | null; onTech?: (v: boolean) => void }) {
  return (
    <UiScale value={1}>
      <header className="tk-top">
        <div className="tk-brand">
          <Orchid size={30} />
          <strong>{coin}</strong>
          {symbol && <span>{symbol}</span>}
        </div>
        <div className="tk-tools">
          {link && (
            <span className={`live ${link}`}>
              <i aria-hidden="true" />
              {link === "live" ? "Live" : link === "connecting" ? "Connecting" : "Reconnecting"}
            </span>
          )}
          {tech !== null && onTech && (
            <label className="switch">
              <input type="checkbox" checked={tech} onChange={(e) => onTech(e.target.checked)} />
              <span>Technical view</span>
            </label>
          )}
        </div>
      </header>
    </UiScale>
  );
}

/* ───────────── The page ───────────── */

export function TrackerPage({ id }: { id: string }) {
  const { search } = useLocation();
  const t = search.get("t");
  const tech = search.get("view") === "tech";
  const { view, problem, link } = useFlow(id, t);
  const { config } = usePublicConfig();
  const coin = config?.brand.coinName ?? view?.token.name ?? "VandaCoin";

  const setTech = (on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set("view", "tech");
    else next.delete("view");
    navigate(`/flows/${encodeURIComponent(id)}?${next.toString()}`, { replace: true });
  };

  const running = Boolean(view && view.status !== "completed" && !STOPPED.has(view.status));
  const now = useNow(running || Boolean(view?.depositInstructions));

  useEffect(() => {
    if (!view) {
      document.title = `${coin} tracker`;
      return;
    }
    const [word] = statusWords(view.kind, view.status);
    document.title = `${word} · ${view.kind === "issuance" ? sgd(view.amountCents) : `${amount(view.amountCents)} ${view.token.symbol}`} · ${coin}`;
  }, [view, coin]);

  const line = useMemo(() => (view ? headline(view) : null), [view]);

  if (!view) {
    const p = problem ? PROBLEM[problem] : null;
    return (
      <div className="tracker">
        <TopBar coin={coin} symbol={config?.token.symbol ?? null} link={null} tech={null} />
        <div className="tk-empty">
          <Orchid size={56} />
          <h1>{p ? p.title : "Loading this flow"}</h1>
          <p>{p ? p.text : "Fetching every step, its times and its proofs from the issuer."}</p>
          {problem === "offline" && <p className="fine">Trying again every few seconds.</p>}
        </div>
      </div>
    );
  }

  const issuance = view.kind === "issuance";
  const total = view.completedAt ? between(view.createdAt, view.completedAt) : now - Date.parse(view.createdAt);
  const stopped = STOPPED.has(view.status) || view.steps.some((s) => s.state === "failed");

  return (
    <div className={`tracker${tech ? " with-tech" : ""}`}>
      <TopBar coin={coin} symbol={view.token.symbol} link={link} tech={tech} onTech={setTech} />

      <section className="tk-hero">
        <div className="tk-hero-main">
          <p className="eyebrow">
            {issuance ? "Issuing coins" : "Redeeming coins"} · {view.partner.name}
            <span className="tk-sub">
              {" "}
              · {issuance ? "to" : "from"} wallet <span className="mono">{short(view.walletAddress, 6)}</span> · started{" "}
              {stamp(view.createdAt)} · {view.chain.name}
            </span>
          </p>
          <h1 className="tk-amount">
            {issuance ? (
              <>
                <span className="cash-ink">{sgd(view.amountCents)}</span>
                <Icon name="arrow" size={30} />
                <span className="coin-ink">
                  {amount(view.amountCents)} <small>{view.token.symbol}</small>
                </span>
              </>
            ) : (
              <>
                <span className="coin-ink">
                  {amount(view.amountCents)} <small>{view.token.symbol}</small>
                </span>
                <Icon name="arrow" size={30} />
                <span className="cash-ink">{sgd(view.amountCents)}</span>
              </>
            )}
          </h1>
        </div>
      </section>

      {/* The one place the state is said in words: what, why, and for how long. */}
      {line && (
        <div className={`tk-headline ${line.tone}`} role="status" aria-live="polite">
          <Icon name={line.tone === "done" ? "check" : line.tone === "wait" ? "clock" : line.tone === "fail" ? "cross" : "bolt"} size={22} />
          <div className="tk-headline-words">
            <p>{line.text}</p>
            {line.why && <p className="tk-why">{line.why}</p>}
          </div>
          <div className="tk-headline-side">
            {total !== null && !stopped && (
              <span className="tk-clock">
                {view.completedAt ? `took ${duration(total)}` : <>running <b className="mono">{stopwatch(total)}</b></>}
              </span>
            )}
            {line.act && (
              <a className="btn small" href={line.act.href} target="_blank" rel="noopener">
                {line.act.label} <Icon name="link" size={13} />
              </a>
            )}
          </div>
        </div>
      )}

      <section className="card tk-line" aria-label={issuance ? "The issuance line" : "The redemption line"}>
        <FlowLine view={view} now={now} proofsOnly={!tech} reasonAbove />
      </section>

      {view.depositInstructions && <DepositPanel d={view.depositInstructions} now={now} />}
      {view.status === "completed" && <Completion view={view} config={config} />}
      {stopped && <Stopped view={view} />}

      {tech && (
        <section className="tk-tech" aria-label="Technical view">
          <RequestCard request={view.request} />
          <SwimLane messages={view.messages} webhooks={view.webhooks} />
          <Webhooks list={view.webhooks} />
        </section>
      )}

      <footer className="tk-foot">
        {view.chain.isLocalDevnet
          ? `${view.chain.name} is a local test chain, not a public network. `
          : `Transactions are on ${view.chain.name}, a public test network. `}
        Money here is sandbox test money and no coin has any value.
      </footer>
    </div>
  );
}
