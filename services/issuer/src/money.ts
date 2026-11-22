/** Integer cents and bigint token units only. No floats anywhere near money. */

export const TOKEN_DECIMALS = 6;
/** 6 token decimals vs 2 fiat decimals: one cent is 10,000 base units. */
export const UNITS_PER_CENT = 10_000n;

export function assertCents(value: unknown, label = "amount"): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative whole number of cents, got ${String(value)}`);
  }
}

export function centsToUnits(cents: number): bigint {
  assertCents(cents);
  return BigInt(cents) * UNITS_PER_CENT;
}

/** Whole cents contained in `units` (rounds down; use `hasSubCentDust` to detect a remainder). */
export function unitsToCents(units: bigint): number {
  const cents = units / UNITS_PER_CENT;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Token amount ${units} is too large to express in cents safely.`);
  }
  return Number(cents);
}

export function hasSubCentDust(units: bigint): boolean {
  return units % UNITS_PER_CENT !== 0n;
}

/** "S$1,234.56" from integer cents, using integer arithmetic only. */
export function formatSgd(cents: number): string {
  const value = BigInt(cents);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const dollars = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}S$${dollars}.${fraction}`;
}
