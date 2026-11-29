/**
 * The seeded generator and the tick model shared by all four Fieldmart builds (02-APP-SPEC.md §3.4).
 * Plain TypeScript with erasable types only, so `node --test` can import it directly.
 */

/** 32-bit generator: returns numbers in [0, 1). */
export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const TICK_SEED = 20261128;

/** The seed of symbol `k`: 20261128 XOR (k × 2654435761 mod 2^32). */
export function symbolSeed(k: number): number {
  return (TICK_SEED ^ Math.imul(k >>> 0, 2654435761)) >>> 0;
}

/** One tick: cents = max(1, round(cents × (1 + (u − 0.5) × 0.004))). */
export function tickCents(cents: number, u: number): number {
  return Math.max(1, Math.round(cents * (1 + (u - 0.5) * 0.004)));
}

/** The price of one symbol, advanced one tick at a time. `n` is the number of ticks applied so far. */
export class SymbolTicker {
  readonly k: number;
  cents: number;
  n = 0;
  private readonly next: () => number;

  constructor(k: number, startCents: number) {
    this.k = k;
    this.cents = startCents;
    this.next = makeRng(symbolSeed(k));
  }

  /** Applies the next tick and returns the new price in cents. */
  tick(): number {
    this.cents = tickCents(this.cents, this.next());
    this.n += 1;
    return this.cents;
  }
}

/** Integer cents as a price, e.g. 10400 -> "$104.00" (shared/labels.json: $<dollars>.<cents>). Never formats a float. */
export function formatCents(cents: number): string {
  return `${cents < 0 ? "-" : ""}$${formatNumber(Math.abs(cents))}`;
}

/** Integer cents as a plain number, e.g. 12345 -> "123.45" (chart axes). */
export function formatNumber(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const c = Math.abs(Math.round(cents));
  const frac = c % 100;
  return `${sign}${Math.floor(c / 100)}.${frac < 10 ? "0" : ""}${frac}`;
}

/** Change in basis points of a percent, as text with two decimals: "+1.23 %". Integer arithmetic only. */
export function formatChange(cents: number, baseCents: number): string {
  if (baseCents <= 0) return "0.00 %";
  const bp = Math.round(((cents - baseCents) * 10000) / baseCents);
  const sign = bp > 0 ? "+" : bp < 0 ? "−" : "";
  const a = Math.abs(bp);
  const frac = a % 100;
  return `${sign}${Math.floor(a / 100)}.${frac < 10 ? "0" : ""}${frac} %`;
}
