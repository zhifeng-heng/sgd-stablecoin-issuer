import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AnimatePresence, motion, useReducedMotion, type TargetAndTransition } from "framer-motion";
import type { Actor, FlowStep, FlowView, IssuanceStepKey, RedemptionStepKey, StepRef } from "../../../../shared/api-v1";
import { amount, between, clock, duration, proseText, sgd, short, stopwatch, waitingPhrase } from "../../format";
import { Icon, Orchid, type GlyphName } from "../../components/Glyphs";
import { CopyButton, Pill, Prose, STEP_WORDS } from "../../components/ui";

/* ───────────── Where the real flow stands ───────────── */

const STEP_ICON: Record<IssuanceStepKey | RedemptionStepKey, GlyphName> = {
  requested: "code",
  funds: "bank",
  checks: "shield",
  approval: "keys",
  attestation: "scale",
  mint: "cube",
  delivered: "wallet",
  collect: "wallet",
  burn: "flame",
  payout: "bank",
  settled: "book",
};

const ACTOR: Record<Actor["kind"], { icon: GlyphName; word: string }> = {
  partner: { icon: "code", word: "Partner" },
  bank: { icon: "bank", word: "Bank" },
  issuer: { icon: "vault", word: "Issuer" },
  officer: { icon: "keys", word: "Officer" },
  policy: { icon: "book", word: "Written policy" },
  chain: { icon: "cube", word: "Blockchain" },
  wallet: { icon: "wallet", word: "Wallet" },
};

/** framer-motion animates pathLength at runtime; its 11.x typings intersect two declarations badly. */
export const drawn = (v: number) => ({ pathLength: v }) as unknown as TargetAndTransition;

const isComplete = (s: FlowStep) => s.state === "done" || s.state === "skipped";

/** The station the real process has reached: the first step not done or skipped, else the last. */
export function targetIndex(steps: FlowStep[]): number {
  const i = steps.findIndex((s) => !isComplete(s));
  return i === -1 ? steps.length - 1 : i;
}

export const STOPPED = new Set(["rejected", "failed", "expired"]);

/**
 * The station the parcel shows. It follows the real target one station at a time, so a burst of
 * steps can be followed by eye. It never shows a station the real process has not reached.
 */
function useTrail(target: number, steps: FlowStep[]): number {
  const [shown, setShown] = useState(target);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;

  useEffect(() => {
    if (shown > target) {
      setShown(target);
      return;
    }
    if (shown === target) return;
    const s = stepsRef.current;
    const quick = s[shown]?.state === "skipped" || s[shown + 1]?.state === "skipped";
    const timer = window.setTimeout(() => setShown(shown + 1), quick ? 220 : 560);
    return () => window.clearTimeout(timer);
  }, [shown, target]);

  return Math.min(shown, target);
}

/* ───────────── Measuring the stations, so one rail works laid out across or down ───────────── */

interface Point {
  x: number;
  y: number;
}

function useAnchors(container: RefObject<HTMLElement>, anchors: RefObject<(HTMLElement | null)[]>, count: number) {
  const [layout, setLayout] = useState<{ pts: Point[]; w: number; h: number }>({ pts: [], w: 0, h: 0 });

  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const measure = () => {
      const box = root.getBoundingClientRect();
      const pts = (anchors.current ?? []).slice(0, count).map((a) => {
        if (!a) return { x: 0, y: 0 };
        const r = a.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2 - box.left), y: Math.round(r.top + r.height / 2 - box.top) };
      });
      const w = Math.round(box.width);
      const h = Math.round(box.height);
      setLayout((prev) =>
        prev.w === w && prev.h === h && prev.pts.length === pts.length && prev.pts.every((p, i) => p.x === pts[i].x && p.y === pts[i].y)
          ? prev
          : { pts, w, h },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const child of Array.from(root.children)) observer.observe(child);
    window.addEventListener("resize", measure);
    void document.fonts?.ready.then(measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [container, anchors, count]);

  return layout;
}

/* ───────────── Pieces of a station ───────────── */

export function ActorChip({ actor }: { actor: Actor }) {
  const a = ACTOR[actor.kind];
  return (
    <span className={`actor ${actor.kind}`} title={`${a.word}: ${actor.label}`}>
      <Icon name={a.icon} size={13} />
      <span>{actor.label}</span>
    </span>
  );
}

function refText(r: StepRef): string {
  if (r.kind === "tx") return short(r.value, 5);
  if (r.value.length > 20) return short(r.value, 6);
  return r.value;
}

export function Refs({ refs }: { refs: StepRef[] }) {
  if (refs.length === 0) return null;
  return (
    <ul className="refs">
      {refs.map((r) => (
        <li key={r.kind + r.value}>
          {r.kind === "block" ? (
            r.url ? (
              <a href={r.url} target="_blank" rel="noreferrer">
                {r.label}
                <Icon name="link" size={12} />
              </a>
            ) : (
              <span className="ref-solo">{r.label}</span>
            )
          ) : (
            <>
              <span className="ref-label">{r.label}</span>
              {r.url ? (
                <a href={r.url} target="_blank" rel="noreferrer" className="mono" title={r.value}>
                  {refText(r)}
                  <Icon name="link" size={12} />
                </a>
              ) : (
                <span className="mono" title={r.value}>
                  {refText(r)}
                </span>
              )}
              {!r.url && (r.kind === "tx" || r.kind === "bank_txn") && <CopyButton text={r.value} what={r.label} label="" />}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** "Two different officers (0 of 2 approved so far), because …" → "two different officers". */
function whoOnly(waitingFor: string): string {
  return waitingPhrase(waitingFor).split(/\s\(|,\s*because\b/)[0];
}

/** References anyone can check for themselves on the chain. */
const ON_CHAIN = new Set<StepRef["kind"]>(["tx", "block"]);

function Station({
  step,
  kind,
  here,
  now,
  proofsOnly,
  reasonAbove,
  anchorRef,
}: {
  step: FlowStep;
  kind: FlowView["kind"];
  here: boolean;
  now: number;
  proofsOnly: boolean;
  reasonAbove: boolean;
  anchorRef: (el: HTMLSpanElement | null) => void;
}) {
  const [word, tone] = STEP_WORDS[step.state];
  const running = (step.state === "waiting" || step.state === "active") && step.startedAt;
  const elapsed = running ? now - Date.parse(step.startedAt!) : null;
  const took = step.state === "done" || step.state === "failed" ? between(step.startedAt, step.finishedAt) : null;

  // A step that finished at once says when, not "took 0.0 s".
  const tookWords = took !== null && took >= 100 ? `took ${duration(took)}` : null;

  /*
   * Seven parts, always in this order and always present (empty when there is nothing to say), so
   * every station shares the same rows (subgrid, pages.css): titles, who acted, the details and the
   * time each line up across the whole line however long any one of them is.
   */
  return (
    <li className={`fl-st is-${step.state}${here ? " here" : ""}`} aria-current={here ? "step" : undefined}>
      <span className="fl-anchor" ref={anchorRef} aria-hidden="true" />
      <div className="fl-node" aria-hidden="true">
        <Icon name={step.key === "approval" && step.actor?.kind === "policy" ? "book" : STEP_ICON[step.key]} size={22} />
        <span className="fl-badge">
          {step.state === "done" && <Icon name="check" size={12} />}
          {step.state === "failed" && <Icon name="cross" size={12} />}
          {step.state === "waiting" && <Icon name="clock" size={12} />}
          {step.state === "skipped" && <Icon name="minus" size={12} />}
        </span>
      </div>
      {/* "Done" is already said by the green tick on the node; every other state is worth a word. */}
      <div className="fl-state">{step.state === "done" ? <span className="sr-only">{word}.</span> : <Pill tone={tone} word={word} />}</div>
      <h3 className="fl-title">{step.title}</h3>
      <div className="fl-actor">{step.actor && <ActorChip actor={step.actor} />}</div>
      <div className="fl-card">
        {step.state === "waiting" && (
          <p className="fl-wait">
            <span>
              Waiting for{" "}
              <b>
                {step.waitingFor ? <Prose text={reasonAbove ? whoOnly(step.waitingFor) : waitingPhrase(step.waitingFor)} /> : "the next party"}
              </b>
            </span>
          </p>
        )}
        {step.detail && (
          <p className="fl-detail">
            <Prose text={step.detail} />
          </p>
        )}
        {step.checks && step.checks.length > 0 && (
          <ul className="fl-checks" aria-label={kind === "issuance" ? "Pre-issue checks" : "Redemption checks"}>
            {step.checks.map((c) => (
              <li key={c.name} className={c.ok ? "ok" : "bad"} title={proseText(c.detail)}>
                <Icon name={c.ok ? "check" : "cross"} size={13} />
                <span>
                  {c.name}
                  <span className="sr-only">{c.ok ? ": passed" : ": failed"}</span>
                  {!c.ok && (
                    <small>
                      <Prose text={c.detail} />
                    </small>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        <Refs refs={proofsOnly ? step.refs.filter((r) => ON_CHAIN.has(r.kind)) : step.refs} />
      </div>
      <p className="fl-time">
        {step.startedAt && (
          <>
            <time dateTime={step.startedAt}>{clock(step.startedAt)}</time>
            {tookWords && <span>{tookWords}</span>}
            {(step.state === "active" || step.state === "waiting") && elapsed !== null && <span>{stopwatch(elapsed)}</span>}
          </>
        )}
      </p>
    </li>
  );
}

/* ───────────── The line ───────────── */

/**
 * `proofsOnly` keeps a station's references to what anyone can check on-chain (transactions, blocks);
 * the issuer's and the bank's own ids (request, bank transaction, ledger entry) wait for the technical view.
 */
export function FlowLine({
  view,
  now,
  proofsOnly = false,
  reasonAbove = false,
}: {
  view: FlowView;
  now: number;
  proofsOnly?: boolean;
  /** The page already says why the flow is waiting, so the station names only who it waits for. */
  reasonAbove?: boolean;
}) {
  const steps = view.steps;
  const n = steps.length;
  const target = targetIndex(steps);
  const shown = useTrail(target, steps);
  const reduce = useReducedMotion();
  const gradientId = `fl-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  const list = useRef<HTMLOListElement>(null);
  const anchors = useRef<(HTMLElement | null)[]>([]);
  const { pts, w, h } = useAnchors(list, anchors, n);
  const ready = pts.length === n && n > 0 && w > 0;

  const arrived = shown === target;
  const here = steps[shown];
  const pivotKey = view.kind === "issuance" ? "mint" : "burn";
  const pivot = steps.findIndex((s) => s.key === pivotKey);
  const pivotDone = pivot !== -1 && steps[pivot].state === "done" && shown >= pivot;
  const isCoin = view.kind === "issuance" ? pivotDone : !pivotDone;

  const settled = arrived && view.status === "completed" && steps.every(isComplete);
  const stopped = arrived && (here?.state === "failed" || STOPPED.has(view.status));
  const waiting = arrived && !stopped && here?.state === "waiting";
  const working = arrived && !stopped && here?.state === "active";

  // Rail geometry: a polyline through every station, filled up to the parcel by length.
  const d = ready ? pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ") : "";
  const segment = (i: number) => (i === 0 ? 0 : Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const total = ready ? pts.reduce((sum, _, i) => sum + segment(i), 0) : 0;
  const upTo = ready ? pts.slice(0, shown + 1).reduce((sum, _, i) => sum + segment(i), 0) : 0;
  const fill = total > 0 ? upTo / total : 0;

  const move = reduce ? { duration: 0 } : { type: "tween" as const, ease: [0.4, 0, 0.2, 1] as const, duration: 0.5 };
  const symbol = view.token.symbol;

  return (
    <div className={`fl ${view.kind}`}>
      <ol className="fl-stations" ref={list}>
        {steps.map((step, i) => (
          <Station
            key={step.key}
            step={step}
            kind={view.kind}
            here={i === shown}
            now={now}
            proofsOnly={proofsOnly}
            reasonAbove={reasonAbove}
            anchorRef={(el) => {
              anchors.current[i] = el;
            }}
          />
        ))}
      </ol>

      {ready && (
        <svg className="fl-rail" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
          <defs>
            <linearGradient
              id={gradientId}
              gradientUnits="userSpaceOnUse"
              x1={pts[0].x}
              y1={pts[0].y}
              x2={pts[n - 1].x}
              y2={pts[n - 1].y}
            >
              <stop offset="0" style={{ stopColor: view.kind === "issuance" ? "var(--cash)" : "var(--coin)" }} />
              <stop offset="1" style={{ stopColor: view.kind === "issuance" ? "var(--coin)" : "var(--cash)" }} />
            </linearGradient>
          </defs>
          <path d={d} className="fl-rail-base" />
          <motion.path
            d={d}
            className="fl-rail-live"
            stroke={`url(#${gradientId})`}
            initial={false}
            animate={drawn(Math.max(fill, 0.0001))}
            transition={move}
          />
        </svg>
      )}

      {ready && (
        <motion.div
          className={`fl-parcel${isCoin ? " coin" : " cash"}${waiting ? " waiting" : ""}${stopped ? " stopped" : ""}${settled ? " settled" : ""}${working ? " working" : ""}`}
          initial={false}
          animate={{ x: pts[shown].x, y: pts[shown].y }}
          transition={move}
          aria-hidden="true"
        >
          <AnimatePresence mode="wait" initial={false}>
            {isCoin ? (
              <motion.span
                key="coin"
                className="fl-coin"
                initial={reduce ? false : { rotateY: 90, opacity: 0 }}
                animate={{ rotateY: 0, opacity: 1 }}
                exit={reduce ? undefined : { rotateY: -90, opacity: 0 }}
                transition={{ duration: 0.28 }}
              >
                <Orchid size={24} className="on-fill" />
              </motion.span>
            ) : (
              <motion.span
                key="cash"
                className="fl-cash"
                initial={reduce ? false : { rotateY: 90, opacity: 0 }}
                animate={{ rotateY: 0, opacity: 1 }}
                exit={reduce ? undefined : { rotateY: -90, opacity: 0 }}
                transition={{ duration: 0.28 }}
              >
                S$
              </motion.span>
            )}
          </AnimatePresence>
          {(waiting || stopped || settled) && (
            <span className="fl-parcel-badge">
              <Icon name={waiting ? "clock" : stopped ? "cross" : "check"} size={12} />
            </span>
          )}
          <span className="fl-tag">{isCoin ? `${amount(view.amountCents)} ${symbol}` : sgd(view.amountCents)}</span>
        </motion.div>
      )}
    </div>
  );
}
