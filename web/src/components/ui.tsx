import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { MintStatus, RedemptionStatus } from "../../../shared/types";
import type { StepState, WalletStatus } from "../../../shared/api-v1";
import { errorText } from "../api";
import { HEX_RUN, prose } from "../format";
import { Icon, type GlyphName } from "./Glyphs";
import { TxLink } from "./TxLink";

/* ───────────── Copy, with a fallback when the browser refuses the clipboard ───────────── */

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* refused: try the older way */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({ text, what, label = "Copy" }: { text: string; what: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const area = useRef<HTMLTextAreaElement>(null);
  const reset = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(reset.current), []);
  useEffect(() => {
    if (state === "manual") {
      area.current?.focus();
      area.current?.select();
    }
  }, [state]);

  const onClick = async () => {
    const ok = await copyText(text);
    window.clearTimeout(reset.current);
    if (ok) {
      setState("copied");
      reset.current = window.setTimeout(() => setState("idle"), 1600);
    } else {
      setState("manual");
    }
  };

  return (
    <span className="copy">
      <button type="button" className="btn tiny ghost" onClick={onClick} aria-label={`Copy ${what}`}>
        <Icon name={state === "copied" ? "check" : "copy"} size={14} />
        <span aria-live="polite">{state === "copied" ? "Copied" : label}</span>
      </button>
      {state === "manual" && (
        <span className="copy-manual" role="group" aria-label={`Copy ${what} by hand`}>
          <textarea ref={area} readOnly value={text} rows={Math.min(8, text.split("\n").length)} />
          <small>
            This browser blocked copying. The text is selected: press <kbd>Ctrl</kbd>+<kbd>C</kbd> or <kbd>⌘</kbd>+<kbd>C</kbd>.
          </small>
          <button type="button" className="btn tiny" onClick={() => setState("idle")}>
            Done
          </button>
        </span>
      )}
    </span>
  );
}

/** A code sample. `display` is what the screen shows (secrets masked); the copy button copies `code`. */
export function CodeBlock({ code, display, title, note }: { code: string; display?: string; title: string; note?: ReactNode }) {
  return (
    <figure className="code">
      <figcaption>
        <span>{title}</span>
        <CopyButton text={code} what={title} />
      </figcaption>
      {note && <p className="code-note">{note}</p>}
      <pre tabIndex={0}>
        <code>{display ?? code}</code>
      </pre>
    </figure>
  );
}

/**
 * A small (i) beside a label that explains it in a sentence or two. Shows on hover and on keyboard
 * focus; a tap toggles it on touch screens, and Escape or tapping elsewhere closes it.
 */
export function InfoTip({ about, children }: { about: string; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLSpanElement>(null);
  // Once it shows, keep it inside the screen: shifted left by however far it would run off the right.
  const fit = () =>
    requestAnimationFrame(() => {
      const el = body.current;
      if (!el) return;
      el.style.setProperty("--shift", "0px");
      const over = el.getBoundingClientRect().right - (window.innerWidth - 12);
      if (over > 0) el.style.setProperty("--shift", `${-Math.ceil(over)}px`);
    });
  useEffect(() => {
    if (open) fit();
  }, [open]);
  return (
    <span className={`infotip${open ? " open" : ""}`} onMouseEnter={fit}>
      <button
        type="button"
        onFocus={fit}
        className="infotip-btn"
        aria-label={`What is ${about}?`}
        aria-describedby={id}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setOpen(false);
            e.currentTarget.blur();
          }
        }}
      >
        <Icon name="info" size={14} />
      </button>
      <span role="tooltip" id={id} className="infotip-body" ref={body}>
        {children}
      </span>
    </span>
  );
}

/** A labelled value with its own copy button. */
export function CopyField({ label, value, display, big }: { label: string; value: string; display?: ReactNode; big?: boolean }) {
  return (
    <div className={`cfield${big ? " big" : ""}`}>
      <dt>{label}</dt>
      <dd>
        <span className="mono">{display ?? value}</span>
        <CopyButton text={value} what={label} />
      </dd>
    </div>
  );
}

/* ───────────── Actions with a busy state and a plain error ───────────── */

export interface Action {
  busy: string | null;
  error: string | null;
  clear: () => void;
  run: (label: string, fn: () => Promise<void>) => void;
}

export function useAction(): Action {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    // Set on every mount: StrictMode mounts, unmounts and mounts again in development.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return {
    busy,
    error,
    clear: () => setError(null),
    run: (label, fn) => {
      setBusy(label);
      setError(null);
      fn()
        .catch((e: unknown) => mounted.current && setError(errorText(e)))
        .finally(() => mounted.current && setBusy(null));
    },
  };
}

export function Alert({ text, onClose }: { text: string; onClose?: () => void }) {
  return (
    <p className="alert" role="alert">
      <Icon name="stop" size={16} />
      <span>{text}</span>
      {onClose && (
        <button type="button" onClick={onClose} aria-label="Dismiss">
          <Icon name="cross" size={14} />
        </button>
      )}
    </p>
  );
}

/* ───────────── Status: never colour alone. Every state carries an icon and a word. ───────────── */

export type Tone = "done" | "wait" | "active" | "fail" | "neutral";

export function Pill({ tone, word, icon }: { tone: Tone; word: string; icon?: GlyphName | "spin" }) {
  const glyph = icon ?? (tone === "done" ? "check" : tone === "wait" ? "clock" : tone === "fail" ? "cross" : tone === "active" ? "spin" : "minus");
  return (
    <span className={`pill ${tone}`}>
      {glyph === "spin" ? <i className="spinner" aria-hidden="true" /> : <Icon name={glyph} size={13} />}
      {word}
    </span>
  );
}

const MINT_WORDS: Record<MintStatus, [string, Tone]> = {
  awaiting_funds: ["Waiting for money", "wait"],
  expired: ["Expired", "fail"],
  funds_received: ["Money received", "active"],
  awaiting_approval: ["Waiting for approval", "wait"],
  approved: ["Approved", "active"],
  attesting: ["Publishing proof of cash", "active"],
  minting: ["Creating coins", "active"],
  completed: ["Complete", "done"],
  rejected: ["Rejected", "fail"],
  failed: ["Failed", "fail"],
};

const REDEEM_WORDS: Record<RedemptionStatus, [string, Tone]> = {
  requested: ["Requested", "active"],
  tokens_received: ["Coins received", "active"],
  awaiting_approval: ["Waiting for approval", "wait"],
  approved: ["Approved", "active"],
  rejected: ["Rejected", "fail"],
  burned: ["Coins destroyed", "active"],
  paid_out: ["Cash paid out", "active"],
  completed: ["Complete", "done"],
  failed: ["Failed", "fail"],
};

export function statusWords(kind: "mint" | "redemption" | "issuance", status: string): [string, Tone] {
  const table = (kind === "redemption" ? REDEEM_WORDS : MINT_WORDS) as Record<string, [string, Tone]>;
  return table[status] ?? [status.replace(/_/g, " "), "neutral"];
}

export function StatusPill({ kind, status }: { kind: "mint" | "redemption" | "issuance"; status: string }) {
  const [word, tone] = statusWords(kind, status);
  return <Pill tone={tone} word={word} />;
}

export const STEP_WORDS: Record<StepState, [string, Tone]> = {
  pending: ["Not yet", "neutral"],
  active: ["Working", "active"],
  waiting: ["Waiting", "wait"],
  done: ["Done", "done"],
  failed: ["Stopped", "fail"],
  skipped: ["Skipped", "neutral"],
};

/**
 * A sentence written by the backend, made readable: times in local time, and every full address or
 * transaction hash shortened to 0x1234…abcd with the full value in a tooltip.
 */
/**
 * A sentence from the issuer, made readable: dates become local, and every transaction hash and
 * wallet address becomes a short link to the chain's explorer (plain short text where there is none).
 */
export function Prose({ text }: { text: string }) {
  const readable = prose(text);
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of readable.matchAll(HEX_RUN)) {
    const at = m.index ?? 0;
    if (at > last) parts.push(readable.slice(last, at));
    parts.push(<TxLink key={at} hash={m[0]} address={m[0].length === 42} />);
    last = at + m[0].length;
  }
  if (last < readable.length) parts.push(readable.slice(last));
  return <>{parts}</>;
}

export function WalletPill({ status }: { status: WalletStatus }) {
  if (status === "active") return <Pill tone="done" word="Active" />;
  if (status === "blocked") return <Pill tone="fail" word="Blocked" />;
  return <Pill tone="wait" word="Screening" />;
}
