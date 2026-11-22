import { useRef, type CSSProperties } from "react";
import { useReducedMotion } from "framer-motion";
import type { FlowMessage, Lane, WebhookDelivery } from "../../../../shared/api-v1";
import { clock, short } from "../../format";

const LANES: { key: Lane; label: string }[] = [
  { key: "partner", label: "Partner" },
  { key: "bank", label: "Bank" },
  { key: "issuer", label: "Issuer" },
  { key: "officers", label: "Officers" },
  { key: "chain", label: "Blockchain" },
  { key: "wallet", label: "Wallet" },
];

/** Arrow colour follows the party the issuer is talking to: blue for the bank, green for the chain and wallet. */
const LANE_TONE: Record<Lane, "cash" | "coin" | "ink" | "wait"> = {
  partner: "ink",
  bank: "cash",
  issuer: "ink",
  officers: "wait",
  chain: "coin",
  wallet: "coin",
};

const W = 1000;
const GUTTER = 104;
const HEAD = 52;
const LINE = 15; // label line height
const CHAR = 7; // generous width of one label character at 12.5px, in viewBox units
const laneW = (W - GUTTER) / LANES.length;
const laneIndex = (lane: Lane) => Math.max(LANES.findIndex((l) => l.key === lane), 0);
const laneX = (lane: Lane) => GUTTER + (laneIndex(lane) + 0.5) * laneW;
const laneName = (lane: Lane) => LANES.find((l) => l.key === lane)?.label ?? lane;
const msgKey = (m: FlowMessage, i: number) => `${m.seq}:${i}`;

/** Greedy word wrap into lines of at most `max` characters. A single longer word keeps its own line. */
function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= max) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

interface Chip {
  text: string;
  tone: "done" | "wait" | "fail";
  detail: string | null;
}

/** A webhook arrow's status from its delivery record, or from the label when the record is not in the view. */
function webhookChip(m: FlowMessage, deliveries: WebhookDelivery[]): Chip {
  const d = deliveries.find((x) => x.id === m.ref?.value);
  if (d) {
    const detail = d.lastError ?? (d.lastStatusCode !== null ? `HTTP ${d.lastStatusCode}` : null);
    if (d.deliveredAt) return { text: d.attempts > 1 ? `delivered on attempt ${d.attempts}` : "delivered", tone: "done", detail: d.attempts > 1 ? detail : null };
    if (d.nextAttemptAt) return { text: `retrying, ${d.attempts} ${d.attempts === 1 ? "attempt" : "attempts"}`, tone: "wait", detail };
    return { text: `not delivered, ${d.attempts} ${d.attempts === 1 ? "attempt" : "attempts"}`, tone: "fail", detail };
  }
  const onAttempt = /delivered on attempt (\d+)/.exec(m.label);
  if (onAttempt) return { text: `delivered on attempt ${onAttempt[1]}`, tone: "done", detail: null };
  const pending = /not delivered yet: (.*); (\d+) attempts?\)/.exec(m.label);
  if (pending) return { text: `retrying, ${pending[2]} ${pending[2] === "1" ? "attempt" : "attempts"}`, tone: "wait", detail: pending[1] };
  return { text: "delivered", tone: "done", detail: null };
}

interface Row {
  m: FlowMessage;
  key: string;
  top: number;
  arrowY: number;
  height: number;
  lines: string[];
  tooltip: string | null; // the full text, when the arrow shows a shorter one
  chip: Chip | null;
}

/** Lays out every message: the label wrapped inside its arrow's span, the row as tall as its label. */
function layout(messages: FlowMessage[], deliveries: WebhookDelivery[]): Row[] {
  let top = HEAD;
  return messages.map((m, i) => {
    const self = m.from === m.to;
    let text = m.label;
    let tooltip: string | null = null;
    let chip: Chip | null = null;
    if (/^Ledger:/.test(m.label)) {
      text = "Ledger entry";
      tooltip = m.label.replace(/^Ledger:\s*/, "Debit and credit: ");
    } else if (m.ref?.kind === "webhook" || /^Webhook /.test(m.label)) {
      text = m.label.replace(/\s*\(.*\)\s*$/, "");
      chip = webhookChip(m, deliveries);
    }
    // Room between the two lanes; a message to itself loops right, towards the next lane.
    const room = self ? laneW * 1.45 - 46 : Math.abs(laneX(m.to) - laneX(m.from)) - 18;
    const lines = wrap(text, Math.max(Math.floor(room / CHAR), 8));
    const labelHeight = self ? Math.max(lines.length - 1, 0) * LINE : lines.length * LINE;
    const arrowY = top + 12 + labelHeight + (self ? 8 : 0);
    const height = arrowY - top + 34;
    const row: Row = { m, key: msgKey(m, i), top, arrowY, height, lines, tooltip, chip };
    top += height;
    return row;
  });
}

function refText(m: FlowMessage): string | null {
  if (!m.ref || m.ref.kind === "webhook") return null;
  if (m.ref.kind === "block") return m.ref.label;
  return m.ref.value.length > 20 ? short(m.ref.value, 6) : m.ref.value;
}

function Arrow({ row, delay, draw, newest, t0 }: { row: Row; delay: number; draw: boolean; newest: boolean; t0: number }) {
  const { m, arrowY: y, lines, chip, tooltip } = row;
  const x1 = laneX(m.from);
  const x2 = laneX(m.to);
  const self = m.from === m.to;
  const dir = x2 >= x1 ? 1 : -1;
  const other = m.from === "issuer" ? m.to : m.from;
  const tone = LANE_TONE[other];

  const line = self ? `M ${x1} ${y - 8} h 36 v 16 h -28` : `M ${x1} ${y} L ${x2 - dir * 9} ${y}`;
  const head = self
    ? `${x1 + 1},${y + 8} ${x1 + 10},${y + 3.5} ${x1 + 10},${y + 12.5}`
    : `${x2},${y} ${x2 - dir * 10},${y - 5.5} ${x2 - dir * 10},${y + 5.5}`;
  const lx = self ? x1 + 46 : (x1 + x2) / 2;
  const anchor = self ? "start" : "middle";
  // Labels sit above their arrow; a self-message's label ends level with its loop.
  const firstLineY = self ? y + 4 - (lines.length - 1) * LINE : y - 10 - (lines.length - 1) * LINE;
  const ref = refText(m);
  const offset = Date.parse(m.at) - t0;
  const below = self ? y + 22 : y + 19;

  // Drawn with CSS (stroke-dashoffset), delayed so arrows present on opening appear in order.
  const timing = { "--d": `${delay}s` } as CSSProperties;
  const anim = draw ? " draw" : "";
  const chipWidth = chip ? chip.text.length * 6.3 + 18 : 0;

  return (
    <g className={`swim-msg tone-${tone}${newest ? " newest" : ""}`}>
      <text x={10} y={y - 2} className="swim-time">
        {clock(m.at)}
      </text>
      <text x={10} y={y + 13} className="swim-delta">
        {offset > 0 ? `+${(offset / 1000).toFixed(1)} s` : "start"}
      </text>
      <path d={line} className={`swim-line${anim}`} pathLength={1} style={timing} />
      <polygon points={head} className={`swim-head-arrow${anim}`} style={timing} />
      <text
        x={lx}
        y={firstLineY}
        textAnchor={anchor}
        className={`swim-label${anim}`}
        style={timing}
        data-span={self ? `${x1},${W}` : `${Math.min(x1, x2)},${Math.max(x1, x2)}`}
      >
        {tooltip && <title>{tooltip}</title>}
        {lines.map((l, k) => (
          <tspan key={k} x={lx} dy={k === 0 ? 0 : LINE}>
            {l}
          </tspan>
        ))}
      </text>
      {chip && (
        <g className={`swim-chip ${chip.tone}${anim}`} style={timing}>
          {chip.detail && <title>{chip.detail}</title>}
          <rect x={lx - (self ? 0 : chipWidth / 2)} y={below - 12} width={chipWidth} height={17} rx={8.5} />
          <text x={self ? lx + chipWidth / 2 : lx} y={below} textAnchor="middle">
            {chip.text}
          </text>
        </g>
      )}
      {ref && (
        <g className={anim.trim()} style={timing}>
          {m.ref?.url ? (
            <a href={m.ref.url} target="_blank" rel="noreferrer">
              <text x={lx} y={below} textAnchor={anchor} className="swim-ref link">
                <title>{m.ref.value}</title>
                {ref} ↗
              </text>
            </a>
          ) : (
            <text x={lx} y={below} textAnchor={anchor} className="swim-ref">
              <title>{m.ref?.value}</title>
              {ref}
            </text>
          )}
        </g>
      )}
    </g>
  );
}

/** Every message between the parties, drawn as it arrives. One arrow per FlowMessage, in order. */
export function SwimLane({ messages, webhooks }: { messages: FlowMessage[]; webhooks: WebhookDelivery[] }) {
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const rows = layout(sorted, webhooks);
  const reduce = useReducedMotion();
  // Messages already present when the diagram opened are drawn in order, quickly; later ones as they come.
  const initial = useRef<Set<string> | null>(null);
  if (initial.current === null) initial.current = new Set(rows.map((r) => r.key));
  const H = (rows.length ? rows[rows.length - 1].top + rows[rows.length - 1].height : HEAD + 60) + 10;
  const t0 = sorted.length ? Date.parse(sorted[0].at) : 0;

  return (
    <figure className="swim card">
      <figcaption>
        <h3>Who talked to whom</h3>
        <p className="hint">
          One arrow per message, in the order the issuer recorded them. Times are when each one happened. Hover a
          ledger entry for its debit and credit.
        </p>
      </figcaption>
      <div className="swim-scroll" tabIndex={0} aria-label="Sequence diagram, scrolls sideways on small screens">
        <svg viewBox={`0 0 ${W} ${H}`} className="swim-svg" role="img" aria-labelledby="swim-desc">
          <desc id="swim-desc">
            {sorted.length
              ? `${sorted.length} messages between the partner, the bank, the issuer, the officers, the blockchain and the wallet.`
              : "No messages yet."}
          </desc>
          {LANES.map((lane, i) => (
            <g key={lane.key}>
              <rect x={GUTTER + i * laneW + 10} y={6} width={laneW - 20} height={32} rx={8} className="swim-lane-head" />
              <text x={laneX(lane.key)} y={27} textAnchor="middle" className="swim-lane-name">
                {lane.label}
              </text>
              <line x1={laneX(lane.key)} x2={laneX(lane.key)} y1={40} y2={H - 6} className="swim-life" />
            </g>
          ))}
          {rows.length === 0 && (
            <text x={GUTTER + (W - GUTTER) / 2} y={HEAD + 34} textAnchor="middle" className="swim-empty">
              Nothing yet. Each call between the parties is drawn here the moment it happens.
            </text>
          )}
          {rows.map((row, i) => (
            <Arrow
              key={row.key}
              row={row}
              draw={!reduce}
              delay={initial.current!.has(row.key) ? Math.min(i * 0.07, 1.4) : 0}
              newest={i === rows.length - 1}
              t0={t0}
            />
          ))}
        </svg>
      </div>
      <ol className="sr-only">
        {rows.map(({ m, key, chip }) => (
          <li key={key}>
            {clock(m.at)}: {laneName(m.from)} to {laneName(m.to)}, {m.label}
            {chip ? ` (${chip.text}${chip.detail ? `: ${chip.detail}` : ""})` : ""}
            {m.ref && m.ref.kind !== "webhook" ? ` (${m.ref.label} ${m.ref.value})` : ""}
          </li>
        ))}
      </ol>
    </figure>
  );
}
