const money = new Intl.NumberFormat("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 12345678 -> "123,456.78" */
export const amount = (cents: number) => money.format(cents / 100);

/** 12345678 -> "S$123,456.78" */
export const sgd = (cents: number) => `S$${amount(cents)}`;

/** 12345678 -> "123456.78", for pasting into a bank form. */
export const plainAmount = (cents: number) => (cents / 100).toFixed(2);

export const short = (hex: string, n = 4) =>
  hex.length > 2 * n + 3 ? `${hex.slice(0, n + 2)}…${hex.slice(-n)}` : hex;

export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-SG", { hour12: false });

/** "20 Nov, 10:42:13" */
export const stamp = (iso: string) =>
  new Date(iso).toLocaleString("en-SG", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

/** "100,000.50" or "S$ 1000" -> integer cents, or null when it is not a positive amount. */
export function toCents(input: string): number | null {
  const cleaned = input.replace(/[^0-9.]/g, "");
  if (!cleaned || cleaned.split(".").length > 2) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}

export const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

/** Milliseconds between two ISO times, or null when either is missing. */
export function between(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? Math.max(ms, 0) : null;
}

/** A finished duration in words: "0.4 s", "12 s", "4 min 12 s", "1 h 3 min". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m} min ${s} s` : `${m} min`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h} h ${rm} min` : `${h} h`;
}

/** A running clock: "0:07", "12:05", "1:02:33". */
export function stopwatch(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** How often the chain seals a block, in words that survive fractional block times. */
export function cadence(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "continuously";
  if (seconds < 0.95) {
    const perSecond = Math.round(1 / seconds);
    return `about ${perSecond} ${plural(perSecond, "block")} a second`;
  }
  if (seconds < 1.5) return "a block about every second";
  if (seconds < 10) {
    const rounded = Math.round(seconds * 10) / 10;
    return `a block about every ${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} seconds`;
  }
  return `a block about every ${Math.round(seconds)} seconds`;
}

/** A random id for Idempotency-Key headers. Works on plain http too, where randomUUID is missing. */
export function uuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      /* insecure context: fall through */
    }
  }
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Shows the start and end of a secret so it can be recognised without being readable from across a room. */
export const mask = (secret: string) => (secret.length > 14 ? `${secret.slice(0, 9)}…${secret.slice(-4)}` : "••••••");

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/g;

/** A backend sentence made readable: ISO timestamps become local dates and times. */
export const prose = (text: string) => text.replace(ISO, (iso) => (Number.isNaN(Date.parse(iso)) ? iso : stamp(iso)));

/**
 * `waitingFor` is a full sentence ("Two different officers (…)."). After "Waiting for", lower-case a
 * leading article or number word and drop the final full stop, so the phrase reads on.
 */
export function waitingPhrase(text: string): string {
  const s = prose(text).trim().replace(/\.+$/, "");
  return s.replace(/^(A|An|The|One|Two|Three|Both|Each|Any|Another)\b/, (w) => w.toLowerCase());
}

/** "S$50,000" for whole dollars, "S$50,000.50" otherwise: for buttons and short sentences. */
export const sgdShort = (cents: number) =>
  cents % 100 === 0 ? `S$${(cents / 100).toLocaleString("en-SG")}` : sgd(cents);

/** Wallet addresses (40 hex) and transaction hashes (64 hex) inside a sentence. */
export const HEX_RUN = /0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?(?![0-9a-fA-F])/g;

/** A backend sentence for places that need a plain string: local times, shortened addresses and hashes. */
export const proseText = (text: string) => prose(text).replace(HEX_RUN, (h) => short(h));
