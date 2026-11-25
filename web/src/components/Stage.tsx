import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { AppState, ApprovalRecord, Customer, MintRequest, PolicyInfo, Redemption } from "../../../shared/types";
import type { Demo } from "../useDemo";
import { amount, clock, plural, sgd, short } from "../format";
import { approverLabel } from "../approvals";
import { trackerHref, TrackerLink } from "../router";
import { Icon, Orchid } from "./Glyphs";
import { SanctionsListLink } from "./SanctionsList";
import { TxLink } from "./TxLink";
import { Pill } from "./ui";

type Flow =
  | { kind: "mint"; id: string; req: MintRequest; customer: Customer | undefined }
  | { kind: "redeem"; id: string; req: Redemption; customer: Customer | undefined };

const STATIONS = [
  { icon: "bank", title: "Partner's bank", caption: "Ordinary money leaves the partner's account." },
  { icon: "vault", title: "Trust account", caption: "Locked away for coin holders. The issuer cannot spend it." },
  { icon: "shield", title: "Checks", caption: "Is the partner allowed? Anyone on a sanctions list?" },
  { icon: "keys", title: "Approval", caption: "" },
  { icon: "cube", title: "Blockchain", caption: "Proof of cash goes public, then coins are created." },
  { icon: "wallet", title: "Partner's wallet", caption: "Digital dollars only the partner controls." },
] as const;

/** The approval station's caption, from the written policy rather than a fixed sentence. */
function approvalCaption(policy: PolicyInfo): string {
  return policy.autoApproveMaxCents > 0
    ? `Up to ${sgd(policy.autoApproveMaxCents)} by written policy. Above ${sgd(policy.dualApprovalThresholdCents)}, two officers.`
    : `No single person can create more than ${sgd(policy.dualApprovalThresholdCents)}.`;
}

const LAST = STATIONS.length - 1;
/** Centre of station i along the line, in percent. Stations sit in six equal columns. */
const at = (i: number) => (100 / STATIONS.length) * (i + 0.5);

/**
 * The newest flow. With `only` set it is the newest flow of that one customer (null means "a customer
 * who has no flow yet"), which is how the guided demo keeps the line on its own story.
 */
function latestFlow(state: AppState, only?: string | null): Flow | null {
  if (only === null) return null;
  const mint = only ? state.mintRequests.find((m) => m.customerId === only) : state.mintRequests[0];
  const redeem = only ? state.redemptions.find((r) => r.customerId === only) : state.redemptions[0];
  const customer = (id: string) => state.customers.find((c) => c.id === id);
  if (!mint && !redeem) return null;
  if (mint && (!redeem || mint.createdAt >= redeem.createdAt)) {
    return { kind: "mint", id: mint.id, req: mint, customer: customer(mint.customerId) };
  }
  return { kind: "redeem", id: redeem!.id, req: redeem!, customer: customer(redeem!.customerId) };
}

/** Where the real process stands right now, as a station index. */
function targetStation(flow: Flow): number {
  if (flow.kind === "mint") {
    const m = flow.req;
    switch (m.status) {
      case "awaiting_funds":
      case "expired":
        return 0;
      case "funds_received":
        return 1;
      case "awaiting_approval":
        return 3;
      case "approved":
      case "attesting":
      case "minting":
        return 4;
      case "completed":
        return 5;
      case "rejected":
        return 0;
      case "failed":
        return m.attestationTxHash || m.approvals.length > 0 ? 4 : 2;
    }
  }
  const r = flow.req;
  switch (r.status) {
    case "requested":
      return 5;
    case "tokens_received":
      return 4;
    case "awaiting_approval":
    case "approved":
      return 3;
    case "rejected":
      return 5; // the held coins went back to the wallet
    case "burned":
      return 1;
    case "paid_out":
    case "completed":
      return 0;
    case "failed":
      return r.burnTxHash ? 1 : r.collectTxHash ? 4 : 5;
  }
}

const isSettled = (flow: Flow) => ["completed", "rejected", "failed", "expired"].includes(flow.req.status);
/** A redemption passes the approval station without stopping when no approval is needed. */
const skipsApproval = (flow: Flow) => flow.kind === "redeem" && flow.req.requiredApprovals === 0;

/**
 * The parcel never shows a station the real process has not reached. It may trail the
 * backend by a beat so a burst of events can be followed by eye, one station at a time.
 */
function useParcel(flow: Flow) {
  const target = targetStation(flow);
  const [shown, setShown] = useState(() => (isSettled(flow) ? target : flow.kind === "mint" ? 0 : LAST));

  // Only primitives in the dependencies: `flow` is rebuilt on every render, and a timer reset on every
  // render (blocks arrive every few hundred milliseconds) would hold the parcel back indefinitely.
  const kind = flow.kind;
  const skips = skipsApproval(flow);
  useEffect(() => {
    if (shown === target) return;
    const next = shown + Math.sign(target - shown);
    // A redemption passes the checks station, and the approval station when none is needed, without stopping.
    const passingThrough = kind === "redeem" && (shown === 2 || (shown === 3 && skips));
    const timer = window.setTimeout(() => setShown(next), passingThrough ? 200 : 700);
    return () => window.clearTimeout(timer);
  }, [shown, target, kind, skips]);

  return { shown, target };
}

function banner(flow: Flow, shown: number, target: number, symbol: string): { text: string; tone: string } {
  const who = flow.customer?.legalName ?? "the partner";
  if (flow.kind === "mint") {
    const m = flow.req;
    if (shown !== target && m.status === "rejected") {
      return { text: `Rejected. The money is on its way back to ${who}'s bank.`, tone: "warn" };
    }
    if (shown !== target) {
      const passing = [
        `${who} sends ${sgd(m.amountCents)} from their bank.`,
        `${sgd(m.amountCents)} is now locked in the trust account.`,
        "Checks on the partner and the wallet are complete.",
        "Approvals recorded.",
        "On the blockchain.",
        "",
      ][shown];
      return { text: passing, tone: "info" };
    }
    switch (m.status) {
      case "awaiting_funds":
        return {
          text: `${who} asked for ${amount(m.requestedAmountCents ?? m.amountCents)} ${symbol}. Waiting for ${sgd(m.requestedAmountCents ?? m.amountCents)} to arrive${m.reference ? ` with reference ${m.reference}` : ""}.`,
          tone: "wait",
        };
      case "expired":
        return { text: `Expired. No money arrived for ${who}'s request${m.expiresAt ? ` by ${clock(m.expiresAt)}` : ""}. Nothing was created.`, tone: "warn" };
      case "funds_received":
        return { text: `${sgd(m.amountCents)} received in trust. Running checks on ${who}.`, tone: "cash" };
      case "awaiting_approval": {
        const left = m.requiredApprovals - m.approvals.length;
        return {
          text: `Waiting for ${left} more ${plural(left, "approval")}. No coin exists until ${m.requiredApprovals === 1 ? "an officer says" : "both officers say"} yes.`,
          tone: "wait",
        };
      }
      case "approved":
      case "attesting":
        return {
          text: `${m.approvalMode === "policy" ? "Approved by written policy" : "Approved"}. Publishing proof of the cash on the blockchain.`,
          tone: "ok",
        };
      case "minting":
        return { text: `Creating ${amount(m.amountCents)} ${symbol}. Waiting for the next block to seal it.`, tone: "coin" };
      case "completed":
        return {
          text: `Issued. ${who} holds ${amount(m.amountCents)} ${symbol}, each one matched by S$1 in trust.`,
          tone: "coin",
        };
      case "rejected":
        return { text: `Rejected. ${sgd(m.amountCents)} went back to ${who}'s bank. No coins were created.`, tone: "warn" };
      case "failed":
        return { text: `Stopped: ${m.failureReason ?? "the request could not be completed"}`, tone: "warn" };
    }
  }
  const r = flow.req;
  if (shown !== target) {
    if (r.status === "rejected") return { text: `Rejected. The coins are on their way back to ${who}'s wallet.`, tone: "warn" };
    return { text: r.burnTxHash ? "Cash is on its way back to the partner." : "Coins on their way to the issuer.", tone: "info" };
  }
  switch (r.status) {
    case "requested":
      return { text: `${who} signed a request to swap ${amount(r.amountCents)} ${symbol} back into cash.`, tone: "coin" };
    case "tokens_received":
      return {
        text:
          r.requiredApprovals > 0
            ? `Coins collected and held by the issuer. Checking whether this needs approval.`
            : `Coins collected. Destroying ${amount(r.amountCents)} ${symbol} on the blockchain.`,
        tone: "coin",
      };
    case "awaiting_approval":
      return {
        text: `Coins held by the issuer. Nothing is destroyed until the treasury officer approves ${amount(r.amountCents)} ${symbol}.`,
        tone: "wait",
      };
    case "approved":
      return { text: `Approved. Destroying ${amount(r.amountCents)} ${symbol} on the blockchain.`, tone: "ok" };
    case "rejected":
      return {
        text: `Rejected. ${amount(r.amountCents)} ${symbol} went back to ${who}'s wallet. No cash moved.${r.failureReason ? ` Reason: ${r.failureReason}` : ""}`,
        tone: "warn",
      };
    case "burned":
      return { text: `Coins destroyed. Paying ${sgd(r.amountCents)} out of the trust account.`, tone: "cash" };
    case "paid_out":
    case "completed":
      return { text: `Redeemed. ${sgd(r.amountCents)} is back in ${who}'s bank and the coins no longer exist.`, tone: "cash" };
    case "failed":
      return { text: `Stopped: ${r.failureReason ?? "the redemption could not be completed"}`, tone: "warn" };
  }
}

function StationDetail({ index, flow, demo }: { index: number; flow: Flow | null; demo: Demo }) {
  const state = demo.state!;
  const { config } = state;
  const customer = flow?.customer;

  if (index === 0) {
    const cents = customer ? demo.bankCents[customer.bankAccountId] : undefined;
    return (
      <>
        <div className="st-value name">{customer ? customer.legalName : "No partner yet"}</div>
        <div className="st-note">{cents !== undefined ? `${sgd(cents)} in their account` : "Their own bank account"}</div>
      </>
    );
  }
  if (index === 1) {
    return (
      <>
        <div className="st-value cash">{sgd(state.bank.trustBalanceCents)}</div>
        <div className="st-note">held at {config.bank.name}</div>
      </>
    );
  }
  if (index === 2) {
    if (flow?.kind === "mint" && flow.req.checks.length > 0) {
      return (
        <ul className="st-checks">
          {flow.req.checks.map((c) => (
            <li key={c.name} className={c.ok ? "ok" : "bad"} title={c.detail}>
              <Icon name={c.ok ? "check" : "cross"} size={13} />
              {c.name}
            </li>
          ))}
        </ul>
      );
    }
    return config.sanctions.loaded ? (
      <>
        <div className="st-value">{config.sanctions.entryCount.toLocaleString("en-SG")}</div>
        <div className="st-note">
          sanctioned names on the live <SanctionsListLink>{config.sanctions.source} list</SanctionsListLink>
        </div>
      </>
    ) : (
      <div className="st-note bad">Sanctions list not loaded. Issuance is blocked until it is.</div>
    );
  }
  if (index === 3) {
    const policy = config.policy;
    // Before money arrives there is nothing to approve yet: show the policy, not "0 of 0".
    if (!flow || (flow.kind === "mint" && (flow.req.status === "awaiting_funds" || flow.req.status === "expired"))) {
      return (
        <>
          <div className="st-keys">
            {policy.approvers.map((a) => (
              <span key={a.id} className="st-key">
                <Icon name="keys" size={13} />
                {a.label}
              </span>
            ))}
          </div>
          <div className="st-note">Two approvals above {sgd(policy.dualApprovalThresholdCents)}</div>
        </>
      );
    }
    const records: ApprovalRecord[] = flow.req.approvals;
    const required = flow.req.requiredApprovals;
    if (flow.kind === "redeem" && required === 0) {
      return <div className="st-note">No approval needed up to {sgd(policy.redemptionApprovalThresholdCents)}</div>;
    }
    const open = Math.max(required - records.length, 0);
    const eligible = flow.kind === "redeem" ? [policy.redemptionApproverId] : policy.approvers.map((a) => a.id);
    const missing = eligible.filter((id) => !records.some((r) => r.approverId === id));
    return (
      <>
        <div className="st-keys">
          {records.map((a) => (
            <span key={a.approverId + a.at} className={`st-key lit${a.approverId === "policy" ? " policy" : ""}`} title={`Approved ${clock(a.at)}`}>
              <Icon name={a.approverId === "policy" ? "book" : "check"} size={13} />
              {a.approverId === "policy" ? "By written policy" : a.approverLabel}
            </span>
          ))}
          {Array.from({ length: open }, (_, i) => (
            <span key={`open-${i}`} className="st-key">
              <Icon name="clock" size={13} />
              {missing[i] ? approverLabel(missing[i], policy) : "Another officer"}
            </span>
          ))}
        </div>
        <div className="st-note">
          {records.length === 1 && records[0].approverId === "policy"
            ? records[0].approverLabel
            : `${records.length} of ${required} ${plural(required, "approval")} recorded`}
        </div>
      </>
    );
  }
  if (index === 4) {
    if (flow?.kind === "mint") {
      const m = flow.req;
      return (
        <ul className="st-checks">
          <li className={m.attestationTxHash ? "ok" : "wait"}>
            <Icon name={m.attestationTxHash ? "check" : "scale"} size={13} />
            Proof of cash {m.attestationTxHash ? <TxLink hash={m.attestationTxHash} chain={config.chain}>published</TxLink> : "not yet published"}
          </li>
          <li className={m.mintBlockNumber !== null ? "ok" : "wait"}>
            <Icon name={m.mintBlockNumber !== null ? "check" : "cube"} size={13} />
            {m.mintBlockNumber !== null ? (
              <>
                Coins created in{" "}
                {m.mintTxHash ? <TxLink hash={m.mintTxHash} chain={config.chain}>block {m.mintBlockNumber}</TxLink> : `block ${m.mintBlockNumber}`}
              </>
            ) : (
              "Coins not yet created"
            )}
          </li>
        </ul>
      );
    }
    if (flow?.kind === "redeem") {
      const r = flow.req;
      return (
        <ul className="st-checks">
          <li className={r.collectTxHash ? "ok" : "wait"}>
            <Icon name={r.collectTxHash ? "check" : "wallet"} size={13} />
            Coins {r.collectTxHash ? <TxLink hash={r.collectTxHash} chain={config.chain}>collected</TxLink> : "not yet collected"}
          </li>
          <li className={r.burnBlockNumber !== null ? "ok" : "wait"}>
            <Icon name={r.burnBlockNumber !== null ? "check" : "cube"} size={13} />
            {r.burnBlockNumber !== null ? (
              <>
                Coins destroyed in{" "}
                {r.burnTxHash ? <TxLink hash={r.burnTxHash} chain={config.chain}>block {r.burnBlockNumber}</TxLink> : `block ${r.burnBlockNumber}`}
              </>
            ) : (
              "Coins not yet destroyed"
            )}
          </li>
        </ul>
      );
    }
    return (
      <>
        <div className="st-value coin">
          {amount(state.token.totalSupplyCents)} <small>{config.token.symbol}</small>
        </div>
        <div className="st-note">in existence on {config.chain.name}</div>
      </>
    );
  }
  const cents = customer ? demo.walletCents[customer.walletAddress.toLowerCase()] : undefined;
  return (
    <>
      <div className="st-value coin">
        {cents !== undefined ? amount(cents) : "0.00"} <small>{config.token.symbol}</small>
      </div>
      <div className="st-note">
        {customer ? `${short(customer.walletAddress)} · read live from the chain` : "No wallet yet"}
      </div>
    </>
  );
}

function Line({ flow, demo }: { flow: Flow; demo: Demo }) {
  const state = demo.state!;
  const symbol = state.config.token.symbol;
  const { shown, target } = useParcel(flow);
  const msg = banner(flow, shown, target, symbol);

  const isCoin =
    flow.kind === "mint"
      ? flow.req.mintBlockNumber !== null && shown >= 4
      : !(flow.req.burnBlockNumber !== null && shown <= 4);
  const arrived = shown === target;
  const stopped = ["failed", "rejected", "expired"].includes(flow.req.status);
  const waiting =
    arrived &&
    !stopped &&
    !["completed", "paid_out"].includes(flow.req.status);
  const sealing =
    arrived &&
    ((flow.kind === "mint" && ["approved", "attesting", "minting"].includes(flow.req.status)) ||
      (flow.kind === "redeem" && flow.req.status === "tokens_received"));
  // Waiting means waiting on someone outside the system: the customer's money, or an officer.
  const holding = arrived && !stopped && ["awaiting_funds", "awaiting_approval"].includes(flow.req.status);
  const busy = waiting && !holding;
  const ease = { type: "tween" as const, ease: [0.4, 0, 0.2, 1] as const, duration: 0.55 };

  const from = flow.kind === "mint" ? at(0) : at(shown);
  const to = flow.kind === "mint" ? at(shown) : at(LAST);

  return (
    <>
      <div className="conduit" aria-hidden="true">
        <div className="conduit-base" />
        <motion.div
          className={`conduit-live ${flow.kind}`}
          initial={false}
          animate={{ left: `${from}%`, width: `${Math.max(to - from, 0)}%` }}
          transition={ease}
        />
        <motion.div
          className={`parcel${holding ? " waiting" : ""}${stopped && arrived ? " stopped" : ""}`}
          initial={false}
          animate={{ left: `${at(shown)}%` }}
          transition={ease}
        >
          <AnimatePresence mode="wait" initial={false}>
            {isCoin ? (
              <motion.div
                key="coin"
                className="parcel-coin"
                initial={{ rotateY: 90, scale: 0.85, opacity: 0 }}
                animate={{ rotateY: 0, scale: 1, opacity: 1 }}
                exit={{ rotateY: -90, scale: 0.85, opacity: 0 }}
                transition={{ duration: 0.3 }}
              >
                <Orchid size={26} className="on-fill" />
              </motion.div>
            ) : (
              <motion.div
                key="cash"
                className="parcel-cash"
                initial={{ rotateY: 90, scale: 0.85, opacity: 0 }}
                animate={{ rotateY: 0, scale: 1, opacity: 1 }}
                exit={{ rotateY: -90, scale: 0.85, opacity: 0 }}
                transition={{ duration: 0.3 }}
              >
                S$
              </motion.div>
            )}
          </AnimatePresence>
          <span className="parcel-tag">
            {isCoin ? `${amount(flow.req.amountCents)} ${symbol}` : sgd(flow.req.amountCents)}
          </span>
        </motion.div>
      </div>

      <ol className="stations">
        {STATIONS.map((s, i) => {
          const done = flow.kind === "mint" ? i < shown : i > shown;
          const active = i === shown;
          const skipped = flow.kind === "redeem" && (i === 2 || (i === 3 && skipsApproval(flow)));
          return (
            <li key={s.title} className={`station${active ? " active" : ""}${done ? " done" : ""}${skipped ? " skipped" : ""}${active && arrived && stopped ? " stopped" : ""}${active && holding ? " waiting" : ""}`}>
              <div className={`st-node${active && sealing && i === 4 ? " sealing" : ""}`}>
                <Icon name={s.icon} size={22} />
                {(done || (active && arrived)) && !skipped && (
                  <span className="st-badge" aria-hidden="true">
                    <Icon name={active && stopped ? "cross" : active && holding ? "clock" : active && busy ? "bolt" : "check"} size={11} />
                  </span>
                )}
              </div>
              <h3>{s.title}</h3>
              {skipped ? (
                <Pill tone="neutral" word="Skipped" />
              ) : done ? (
                <Pill tone="done" word="Done" />
              ) : active && arrived && stopped ? (
                <Pill tone="fail" word="Stopped" />
              ) : active && holding ? (
                <Pill tone="wait" word="Waiting" />
              ) : active && busy ? (
                <Pill tone="active" word="Working" />
              ) : active && arrived ? (
                <Pill tone="done" word="Done" />
              ) : null}
              <p className="st-caption">{i === 3 ? approvalCaption(state.config.policy) : s.caption}</p>
              <div className="st-live">
                <StationDetail index={i} flow={flow} demo={demo} />
              </div>
            </li>
          );
        })}
      </ol>

      <AnimatePresence mode="wait">
        <motion.p
          key={msg.text}
          className={`stage-banner tone-${msg.tone}`}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.25 }}
          role="status"
        >
          {msg.text || " "}
        </motion.p>
      </AnimatePresence>
    </>
  );
}

export function Stage({ demo, customerId }: { demo: Demo; customerId?: string | null }) {
  const state = demo.state!;
  const flow = latestFlow(state, customerId);

  return (
    <section className="stage" aria-label="The issuance line">
      <header className="section-head row">
        <div>
          <h2>The issuance line</h2>
          <p>
            {flow?.kind === "redeem"
              ? "A real redemption, right to left. Coins are destroyed before any cash leaves."
              : "One Singapore dollar becomes one digital dollar. A step lights up only after it has really happened."}
          </p>
        </div>
        {flow?.req.trackingUrl && (
          <TrackerLink className="btn small" to={trackerHref(flow.req.trackingUrl)}>
            Open the live tracker
            <Icon name="link" size={14} />
          </TrackerLink>
        )}
      </header>

      <div className="stage-scroll">
        <div className="stage-inner">
          {flow ? (
            <Line key={flow.id} flow={flow} demo={demo} />
          ) : (
            <>
              <div className="conduit" aria-hidden="true">
                <div className="conduit-base" />
              </div>
              <ol className="stations">
                {STATIONS.map((s, i) => (
                  <li key={s.title} className="station">
                    <div className="st-node">
                      <Icon name={s.icon} size={22} />
                    </div>
                    <h3>{s.title}</h3>
                    <p className="st-caption">{i === 3 ? approvalCaption(state.config.policy) : s.caption}</p>
                    <div className="st-live">
                      <StationDetail index={i} flow={null} demo={demo} />
                    </div>
                  </li>
                ))}
              </ol>
              <p className="stage-banner tone-info" role="status">
                Nothing has been issued yet. Onboard a partner and send cash, or create a mint through the partner API,
                to set the line in motion.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
