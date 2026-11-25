import { useEffect, useRef, useState } from "react";
import type { CheckResult } from "../../../../shared/types";
import { errorText, publicApi, type ApprovalQueue } from "../../api";
import { eligibleApprovers, fromMint, fromRedemption, isPolicy, policyReason, verdictFor, type ApprovalItem } from "../../approvals";
import { amount, clock, plural, sgd, short, stopwatch } from "../../format";
import { usePresenter } from "../../presenter";
import { trackerHref, trackerParams, TrackerLink } from "../../router";
import type { StaffSession } from "../../session";
import { useNow } from "../../useFlow";
import type { Demo } from "../../useDemo";
import { SwitchTo } from "../../components/Account";
import { Icon } from "../../components/Glyphs";
import { Alert, Pill, Prose, useAction } from "../../components/ui";

/** A redemption's checks live in its FlowView, read through the same capability link the partner has. */
function useFlowChecks(trackingUrl: string, enabled: boolean, lastSeq: number): CheckResult[] | null {
  const [checks, setChecks] = useState<CheckResult[] | null>(null);
  useEffect(() => {
    const p = trackerParams(trackingUrl);
    if (!enabled || !p) return;
    let cancelled = false;
    publicApi
      .flow(p.id, p.t)
      .then((v) => !cancelled && setChecks(v.steps.find((s) => s.key === "checks")?.checks ?? null))
      .catch(() => !cancelled && setChecks(null));
    return () => {
      cancelled = true;
    };
  }, [trackingUrl, enabled, lastSeq]);
  return checks;
}

/** The request a presenter switched officer on, to bring back into view once the queue reloads as them. */
let switchedOn: string | null = null;

function QueueItem({ demo, session, item, now }: { demo: Demo; session: StaffSession; item: ApprovalItem; now: number }) {
  const state = demo.state!;
  const { policy, token } = state.config;
  const act = useAction();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const flowChecks = useFlowChecks(item.trackingUrl, item.kind === "redemption", state.lastSeq);
  const checks = item.checks ?? flowChecks;

  const partner = state.customers.find((c) => c.id === item.customerId);
  const verdict = verdictFor(item, session.user, policy);
  const isMint = item.kind === "mint";

  const approve = () =>
    act.run("approve", async () => {
      await (isMint ? demo.api.approveMint(item.id) : demo.api.approveRedemption(item.id));
      setDone("Approval recorded.");
    });
  const reject = () =>
    act.run("reject", async () => {
      const why = reason.trim();
      if (!why) throw new Error("Say why, in a sentence. The partner sees this reason.");
      await (isMint ? demo.api.rejectMint(item.id, why) : demo.api.rejectRedemption(item.id, why));
      setDone(isMint ? "Rejected. The money goes back to the partner's bank." : "Rejected. The coins go back to the partner's wallet.");
      setRejecting(false);
    });

  const failed = checks?.filter((c) => !c.ok).length ?? 0;
  const missing = Math.max(0, item.requiredApprovals - item.approvals.length);

  // Presenting: the logins that could give an approval still missing here, one click away.
  const { kit } = usePresenter();
  const taken = new Set(item.approvals.map((a) => a.approverId));
  const eligible = eligibleApprovers(item, policy);
  const switchTo =
    missing > 0 && !verdict.canApprove
      ? (kit?.logins ?? []).filter((l) => l.username !== session.user.username && l.roles.some((r) => eligible.includes(r) && !taken.has(r)))
      : [];
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (switchedOn !== item.id) return;
    switchedOn = null;
    const el = row.current;
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.classList.add("flash");
  }, [item.id]);

  /*
   * Two halves: what is being asked (left) and the decision (right). The automatic checks fold to one
   * line when they all passed, and open by themselves when one did not.
   */
  return (
    <li className={`q-item ${item.kind}`} ref={row}>
      <div className="q-what">
        <header className="q-head">
          <span className={`q-kind ${item.kind}`}>
            <Icon name={isMint ? "cube" : "flame"} size={15} />
            {isMint ? "Issue coins" : "Redeem coins"}
          </span>
          <span className="q-age">
            <Icon name="clock" size={13} /> waiting {stopwatch(now - Date.parse(item.createdAt))}
          </span>
        </header>

        <div className="q-main">
          <p className="q-amount">
            {isMint ? (
              <span className="cash-ink">{sgd(item.amountCents)}</span>
            ) : (
              <span className="coin-ink">
                {amount(item.amountCents)} <small>{token.symbol}</small>
              </span>
            )}
          </p>
          <p className="q-who">
            <b>{partner?.legalName ?? "Unknown partner"}</b>
            <span className="mono">wallet {short(item.walletAddress)}</span>
          </p>
          <p className="hint">{policyReason(item, policy)}</p>
        </div>

        {checks && checks.length > 0 && (
          <details className={`q-checks-box${failed ? " bad" : ""}`} open={failed > 0}>
            <summary>
              <Icon name={failed ? "cross" : "check"} size={14} />
              {failed ? `${failed} of ${checks.length} automatic checks failed` : `All ${checks.length} automatic checks passed`}
            </summary>
            <ul className="q-checks" aria-label="Automatic checks">
              {checks.map((c) => (
                <li key={c.name} className={c.ok ? "ok" : "bad"}>
                  <Icon name={c.ok ? "check" : "cross"} size={14} />
                  <span>
                    {c.name}
                    <small>
                      <Prose text={c.detail} />
                    </small>
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <div className="q-decide">
        <div className="q-approvals">
          <span className="q-count">
            {item.approvals.length} of {item.requiredApprovals} {plural(item.requiredApprovals, "approval")}
          </span>
          <div className="q-slots">
            {item.approvals.map((a) => (
              <Pill key={a.approverId + a.at} tone="done" icon={isPolicy(a) ? "book" : "check"} word={`${a.approverLabel} · ${clock(a.at)}`} />
            ))}
            {Array.from({ length: missing }, (_, i) => (
              <span key={i} className="q-slot">
                <Icon name="clock" size={13} />
                {item.approvals.length + i === 0 ? "An officer" : "A second, different officer"}
              </span>
            ))}
          </div>
        </div>

        <p className={`q-verdict tone-${verdict.tone}`}>
          <Icon name={verdict.canApprove ? "keys" : verdict.tone === "wait" ? "clock" : "eye"} size={15} />
          {verdict.note}
        </p>

        {done && (
          <p className="result active" role="status">
            <Icon name="check" size={15} />
            {done}
          </p>
        )}
        {act.error && <Alert text={act.error} onClose={act.clear} />}

        {rejecting ? (
          <div className="q-reject">
            <label>
              Reason for rejecting
              <textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Amount does not match the partner's order"
                autoFocus
              />
            </label>
            <div className="actions">
              <button className="btn danger solid" onClick={reject} disabled={act.busy !== null}>
                <Icon name="cross" size={16} />
                {act.busy === "reject" ? "Rejecting…" : isMint ? "Reject and refund" : "Reject and return the coins"}
              </button>
              <button className="btn ghost" onClick={() => setRejecting(false)} disabled={act.busy !== null}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="actions q-actions">
            {/*
              Only the buttons this login may use: a watcher sees why above, and the tracker. On a local
              demo, a login that cannot give the approval still missing is offered the ones that can.
            */}
            {verdict.canApprove ? (
              <button className="btn primary" onClick={approve} disabled={act.busy !== null}>
                <Icon name="check" size={16} />
                {act.busy === "approve" ? "Approving…" : "Approve"}
              </button>
            ) : (
              <SwitchTo logins={switchTo} onPick={() => (switchedOn = item.id)} />
            )}
            {verdict.canReject && (
              <button className="btn danger" onClick={() => setRejecting(true)} disabled={act.busy !== null}>
                <Icon name="cross" size={16} />
                Reject
              </button>
            )}
            <TrackerLink className="btn ghost" to={trackerHref(item.trackingUrl)}>
              Open tracker <Icon name="link" size={14} />
            </TrackerLink>
          </div>
        )}
      </div>
    </li>
  );
}

/** Everything waiting for an officer, live. Refetched on every event the issuer emits. */
export function Queue({ demo, session }: { demo: Demo; session: StaffSession }) {
  const state = demo.state!;
  const [queue, setQueue] = useState<ApprovalQueue | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    demo.api
      .approvals()
      .then((q) => {
        if (cancelled) return;
        setQueue(q);
        setError(null);
      })
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [demo.api, state.lastSeq]);

  const items: ApprovalItem[] = queue
    ? [...queue.mints.map(fromMint), ...queue.redemptions.map(fromRedemption)].sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : 1,
      )
    : [];
  const now = useNow(items.length > 0);
  const roles = session.user.roles.filter((r) => r !== "admin");

  return (
    <section className="panel queue" aria-labelledby="queue-title">
      <header className="section-head row">
        <div>
          <h2 id="queue-title">Waiting for approval</h2>
          <p>
            {roles.length
              ? `You approve as ${roles.map((r) => state.config.policy.approvers.find((a) => a.id === r)?.label ?? r).join(" and ")}. Oldest first.`
              : "Your login has no approver role. You can see the queue but not approve."}
          </p>
        </div>
        {queue && (
          <Pill tone={items.length ? "wait" : "done"} word={items.length ? `${items.length} waiting` : "Queue clear"} />
        )}
      </header>
      {error && <Alert text={error} />}
      {!queue && !error && <p className="empty">Loading the queue…</p>}
      {queue && items.length === 0 && (
        <div className="q-empty">
          <Icon name="check" size={22} />
          <p>
            Nothing is waiting.{" "}
            {state.config.policy.autoApproveMaxCents > 0
              ? `Mints above ${sgd(state.config.policy.autoApproveMaxCents)}`
              : "Every mint"}{" "}
            and redemptions above {sgd(state.config.policy.redemptionApprovalThresholdCents)} appear here the moment
            their checks pass. This page updates by itself.
          </p>
        </div>
      )}
      {items.length > 0 && (
        <ol className="q-list">
          {items.map((item) => (
            // Per login: a switch to the other officer starts the row afresh, with their own buttons.
            <QueueItem key={`${item.id}:${session.user.username}`} demo={demo} session={session} item={item} now={now} />
          ))}
        </ol>
      )}
    </section>
  );
}
