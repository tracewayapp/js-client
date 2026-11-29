/**
 * The Markets screen's live data (02-APP-SPEC.md §2.3, §3.4). Every symbol k has its own generator; tick n happens
 * n × 100 ms after the Markets screen first appeared. On each tick every symbol's price advances one step; the
 * header and chart show the selected symbol every tick, and the watchlist shows a new price for 30 of the 300
 * symbols per tick, in round-robin order. Ticks are computed from elapsed time, so a slow device catches up to the
 * same numbers instead of drifting.
 */
import { SymbolTicker } from "./rng";
import type { Candle, SymbolInfo } from "./data";

export const TIMEFRAMES = ["1H", "1D", "1W", "1M", "1Y"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const TICK_MS = 100;
export const TICKS_PER_CANDLE = 50;
export const ROTATE_PER_TICK = 30;
const SPARK_POINTS = 24;

export class Market {
  symbols: SymbolInfo[] = [];
  tickers: SymbolTicker[] = [];
  /** Price per symbol as the watchlist shows it. */
  shown: number[] = [];
  /** Previous shown price, for the colour of the change. */
  prevShown: number[] = [];
  spark: number[][] = [];
  /** Last tick applied, -1 before the first. */
  n = -1;
  t0 = 0;
  selected = 0;
  tf: Timeframe = "1D";
  /** The selected symbol's series: fixture candles, then the live ones. */
  candles: Candle[] = [];
  candleStep = 60;
  /** Header price before the last tick (for the flash direction). */
  lastDir: "up" | "down" | "flat" = "flat";
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  version = 0;

  get ready(): boolean {
    return this.tickers.length > 0;
  }

  load(symbols: SymbolInfo[]): void {
    if (this.ready) return;
    this.symbols = symbols;
    this.tickers = symbols.map((s, i) => new SymbolTicker(Number.isFinite(s.seedIndex) ? s.seedIndex : i, s.startCents));
    this.shown = symbols.map((s) => s.startCents);
    this.prevShown = this.shown.slice();
    this.spark = symbols.map((s) => [s.startCents]);
  }

  setCandles(candles: Candle[]): void {
    const norm = candles.map((c) => [c[0] > 1e11 ? Math.round(c[0] / 1000) : c[0], c[1], c[2], c[3], c[4]] as Candle);
    this.candles = norm;
    const a = norm[norm.length - 2];
    const b = norm[norm.length - 1];
    this.candleStep = a && b ? Math.max(1, b[0] - a[0]) : 60;
    this.emit();
  }

  /** Starts the clock on the first appearance of the screen and keeps it running while the screen is shown. */
  start(): void {
    if (this.t0 === 0) this.t0 = Date.now();
    if (this.timer) return;
    this.catchUp();
    this.timer = setInterval(() => this.catchUp(), TICK_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  catchUp(): void {
    if (!this.ready || this.t0 === 0) return;
    const target = Math.floor((Date.now() - this.t0) / TICK_MS);
    if (target <= this.n) return;
    for (let i = this.n + 1; i <= target; i++) this.apply(i);
    this.n = target;
    this.emit();
  }

  private apply(i: number): void {
    const sel = this.selected;
    const before = this.tickers[sel]?.cents ?? 0;
    for (const t of this.tickers) t.tick();
    const count = this.tickers.length;
    for (let j = 0; j < ROTATE_PER_TICK && j < count; j++) {
      const k = (i * ROTATE_PER_TICK + j) % count;
      this.prevShown[k] = this.shown[k]!;
      this.shown[k] = this.tickers[k]!.cents;
      const sp = this.spark[k]!;
      sp.push(this.shown[k]!);
      if (sp.length > SPARK_POINTS) sp.shift();
    }
    const price = this.tickers[sel]?.cents ?? 0;
    this.lastDir = price > before ? "up" : price < before ? "down" : "flat";
    const last = this.candles[this.candles.length - 1];
    if (!last) return;
    if (i % TICKS_PER_CANDLE === 0) {
      this.candles.push([last[0] + this.candleStep, price, price, price, price]);
    } else {
      last[2] = Math.max(last[2], price);
      last[3] = Math.min(last[3], price);
      last[4] = price;
    }
  }

  price(k = this.selected): number {
    return this.tickers[k]?.cents ?? this.symbols[k]?.startCents ?? 0;
  }

  select(k: number): void {
    this.selected = k;
    this.emit();
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getVersion = (): number => this.version;
  private emit(): void {
    this.version += 1;
    for (const l of this.listeners) l();
  }
}

export const market = new Market();
