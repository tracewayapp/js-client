import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as RPointerEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CandlestickSeries, createChart, CrosshairMode, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { cached, getCandles, getQuotes, getSymbols, type Candle } from "../data";
import { market, TIMEFRAMES, type Timeframe } from "../market";
import { formatCents, formatChange, formatNumber, makeRng } from "../rng";
import { fill, L } from "../labels";
import { settings } from "../settings";
import { Sheet, Sparkline } from "../components/ui";

function useMarket(): number {
  return useSyncExternalStore(market.subscribe, market.getVersion, market.getVersion);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => (n < 10 ? `0${n}` : String(n));
/** Fixture time (seconds) as UTC text; never the device clock. */
function timeText(t: number, step: number, withDate = false): string {
  const d = new Date(t * 1000);
  const date = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const time = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
  if (step >= 86400) return withDate ? `${date} ${d.getUTCFullYear()}` : date;
  return withDate ? `${date} ${time}` : time;
}

interface Tip {
  x: number;
  lines: string[];
}
function tipFor(c: Candle, step: number): string[] {
  return [timeText(c[0], step, true), `O ${formatNumber(c[1])}  H ${formatNumber(c[2])}`, `L ${formatNumber(c[3])}  C ${formatNumber(c[4])}`];
}

interface Labels {
  y: Array<{ y: number; text: string }>;
  x: Array<{ x: number; text: string }>;
  price: { y: number; text: string } | null;
}
const NO_LABELS: Labels = { y: [], x: [], price: null };
const sameLabels = (a: Labels, b: Labels) => JSON.stringify(a) === JSON.stringify(b);

const CHART_H = 240;
const AXIS_W = 64;

/** Canvas chart (default): lightweight-charts draws the candles; axis and price labels are real text. */
function CanvasChart() {
  const host = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const dataRef = useRef<{ arr: Candle[] | null; len: number }>({ arr: null, len: 0 });
  const [labels, setLabels] = useState<Labels>(NO_LABELS);
  const [tip, setTip] = useState<Tip | null>(null);
  const version = useMarket();

  useEffect(() => {
    const chart = createChart(host.current!, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: "#5b6770" },
      grid: { vertLines: { color: "rgba(120,130,140,0.12)" }, horzLines: { color: "rgba(120,130,140,0.12)" } },
      rightPriceScale: { visible: false },
      leftPriceScale: { visible: false },
      timeScale: { visible: false, rightOffset: 3, barSpacing: 5, shiftVisibleRangeOnNewBar: true },
      handleScroll: false,
      handleScale: false,
      crosshair: { mode: CrosshairMode.Normal, horzLine: { visible: false, labelVisible: false }, vertLine: { labelVisible: false } },
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#1b9e5a",
      downColor: "#d64545",
      wickUpColor: "#1b9e5a",
      wickDownColor: "#d64545",
      borderVisible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    chartRef.current = chart;
    seriesRef.current = series;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      dataRef.current = { arr: null, len: 0 };
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    const arr = market.candles;
    if (!chart || !series || arr.length === 0) return;
    const bar = (c: Candle) => ({ time: c[0] as UTCTimestamp, open: c[1], high: c[2], low: c[3], close: c[4] });
    const d = dataRef.current;
    if (d.arr !== arr) {
      series.setData(arr.map(bar));
      chart.timeScale().setVisibleLogicalRange({ from: arr.length - 60, to: arr.length + 2 });
      d.arr = arr;
      d.len = arr.length;
    } else {
      if (arr.length > d.len) {
        for (let i = d.len - 1; i < arr.length; i++) series.update(bar(arr[i]!));
        d.len = arr.length;
      } else series.update(bar(arr[arr.length - 1]!));
    }
    // Labels as text, from the chart's own scales.
    const el = host.current!;
    const h = el.clientHeight;
    const w = el.clientWidth;
    const y = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => {
      const p = series.coordinateToPrice(f * h);
      return { y: Math.round(f * h), text: p == null ? "" : formatNumber(Math.round(p)) };
    });
    const ts = chart.timeScale();
    const x = [0.12, 0.38, 0.64, 0.9].map((f) => {
      const t = ts.coordinateToTime(f * (w - AXIS_W));
      return { x: Math.round(f * (w - AXIS_W)), text: typeof t === "number" ? timeText(t, market.candleStep) : "" };
    });
    const priceNow = market.price();
    const py = series.priceToCoordinate(priceNow);
    const next: Labels = { y, x, price: py == null ? null : { y: Math.round(py), text: formatNumber(priceNow) } };
    setLabels((old) => (sameLabels(old, next) ? old : next));
  }, [version]);

  const onPointer = (e: RPointerEvent<HTMLDivElement>) => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    if (e.type === "pointerdown") e.currentTarget.setPointerCapture(e.pointerId);
    if (e.type === "pointermove" && e.buttons === 0 && e.pointerType !== "mouse") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width - AXIS_W, e.clientX - rect.left));
    const logical = chart.timeScale().coordinateToLogical(x);
    if (logical == null) return;
    const arr = market.candles;
    const c = arr[Math.max(0, Math.min(arr.length - 1, Math.round(logical)))];
    if (!c) return;
    chart.setCrosshairPosition(c[4], c[0] as UTCTimestamp, series);
    setTip({ x, lines: tipFor(c, market.candleStep) });
  };
  const endPointer = () => {
    chartRef.current?.clearCrosshairPosition();
    setTip(null);
  };

  return (
    <div className="fm-chart" data-testid="fm-markets-chart" id="fm-markets-chart" style={{ height: CHART_H }}>
      <div className="fm-chart-canvas" ref={host} style={{ right: AXIS_W }} />
      <ChartLabels labels={labels} />
      {tip ? <ChartTip tip={tip} /> : null}
      <div
        className="fm-chart-touch"
        onPointerDown={onPointer}
        onPointerMove={(e) => (e.buttons || tip ? onPointer(e) : undefined)}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={(e) => (e.pointerType === "mouse" ? endPointer() : undefined)}
      />
    </div>
  );
}

function ChartLabels({ labels }: { labels: Labels }) {
  return (
    <>
      <div className="fm-axis-y" style={{ width: AXIS_W }}>
        {labels.y.map((l, i) => (
          <span key={i} style={{ top: l.y }}>
            {l.text}
          </span>
        ))}
      </div>
      <div className="fm-axis-x" style={{ right: AXIS_W }}>
        {labels.x.map((l, i) => (
          <span key={i} style={{ left: l.x }}>
            {l.text}
          </span>
        ))}
      </div>
      {labels.price ? (
        <span className="fm-price-tag" style={{ top: labels.price.y, width: AXIS_W }}>
          {labels.price.text}
        </span>
      ) : null}
    </>
  );
}

function ChartTip({ tip }: { tip: Tip }) {
  return (
    <div className="fm-chart-tip" style={tip.x > 150 ? { right: `calc(100% - ${tip.x - 10}px)` } : { left: tip.x + 10 }} role="tooltip">
      {tip.lines.map((l, i) => (
        <span key={i}>{l}</span>
      ))}
    </div>
  );
}

/** SVG chart (`fmChart=svg`): 60 candles as rect and line, the closes as one path, text labels. */
function SvgChart() {
  useMarket();
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(360);
  const [tipIndex, setTipIndex] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 360));
    ro.observe(el);
    setW(el.clientWidth || 360);
    return () => ro.disconnect();
  }, []);
  const all = market.candles;
  const shown = all.slice(-60);
  const plotW = Math.max(100, w - AXIS_W);
  const h = CHART_H - 22;
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of shown) {
    if (c[3] < lo) lo = c[3];
    if (c[2] > hi) hi = c[2];
  }
  if (!Number.isFinite(lo)) {
    lo = 0;
    hi = 1;
  }
  const pad = Math.max(1, Math.round((hi - lo) * 0.08));
  lo -= pad;
  hi += pad;
  const yOf = (p: number) => ((hi - p) / (hi - lo || 1)) * h;
  const step = plotW / 60;
  const bodyW = Math.max(1, step * 0.6);
  const xOf = (i: number) => i * step + step / 2;
  const d = shown.map((c, i) => `${i ? "L" : "M"}${xOf(i).toFixed(1)} ${yOf(c[4]).toFixed(1)}`).join(" ");
  const ylabels = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => ({ y: f * h, text: formatNumber(Math.round(hi - f * (hi - lo))) }));
  const xlabels = [6, 22, 38, 54].filter((i) => shown[i]).map((i) => ({ x: xOf(i), text: timeText(shown[i]![0], market.candleStep) }));
  const priceNow = market.price();
  const onPointer = (e: RPointerEvent<SVGSVGElement>) => {
    if (e.type === "pointerdown") e.currentTarget.setPointerCapture(e.pointerId);
    else if (e.buttons === 0 && e.pointerType !== "mouse") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left) / step);
    setTipIndex(Math.max(0, Math.min(shown.length - 1, i)));
  };
  const tipC = tipIndex == null ? null : shown[tipIndex];
  return (
    <div className="fm-chart fm-chart-svg" ref={ref} data-testid="fm-markets-chart" id="fm-markets-chart" style={{ height: CHART_H }}>
      <svg
        width={w}
        height={CHART_H}
        viewBox={`0 0 ${w} ${CHART_H}`}
        className="fm-svg"
        onPointerDown={onPointer}
        onPointerMove={(e) => (e.buttons || tipIndex != null ? onPointer(e) : undefined)}
        onPointerUp={() => setTipIndex(null)}
        onPointerCancel={() => setTipIndex(null)}
      >
        {ylabels.map((l, i) => (
          <line key={`g${i}`} x1={0} x2={plotW} y1={l.y} y2={l.y} className="fm-svg-grid" />
        ))}
        <path d={d} className="fm-svg-close" />
        {shown.map((c, i) => {
          const up = c[4] >= c[1];
          const x = xOf(i);
          const top = yOf(Math.max(c[1], c[4]));
          const bottom = yOf(Math.min(c[1], c[4]));
          return (
            <g key={i} className={up ? "up" : "down"}>
              <line x1={x} x2={x} y1={yOf(c[2])} y2={yOf(c[3])} />
              <rect x={x - bodyW / 2} y={top} width={bodyW} height={Math.max(1, bottom - top)} />
            </g>
          );
        })}
        {ylabels.map((l, i) => (
          <text key={`y${i}`} x={plotW + 6} y={l.y + 4} className="fm-svg-label">
            {l.text}
          </text>
        ))}
        {xlabels.map((l, i) => (
          <text key={`x${i}`} x={l.x} y={CHART_H - 6} className="fm-svg-label" textAnchor="middle">
            {l.text}
          </text>
        ))}
        <g className="fm-svg-price">
          <rect x={plotW} y={yOf(priceNow) - 9} width={AXIS_W} height={18} rx={3} />
          <text x={plotW + 6} y={yOf(priceNow) + 4}>
            {formatNumber(priceNow)}
          </text>
        </g>
        {tipC ? <line x1={xOf(tipIndex!)} x2={xOf(tipIndex!)} y1={0} y2={h} className="fm-svg-cross" /> : null}
      </svg>
      {tipC ? <ChartTip tip={{ x: xOf(tipIndex!), lines: tipFor(tipC, market.candleStep) }} /> : null}
    </div>
  );
}

function OrderBook({ onClose }: { onClose: () => void }) {
  useMarket();
  const [sizes, setSizes] = useState(() => {
    const r = makeRng(5150);
    return Array.from({ length: 40 }, () => 1 + Math.floor(r() * 900));
  });
  useEffect(() => {
    const r = makeRng(7331);
    const id = setInterval(() => setSizes((s) => s.map((v) => Math.max(1, v + Math.round((r() - 0.5) * 120)))), 200);
    return () => clearInterval(id);
  }, []);
  const p = market.price();
  const tick = Math.max(1, Math.round(p / 2000));
  return (
    <Sheet
      testId="fm-markets-book"
      title={L.markets.orderBook}
      onClose={onClose}
      footer={
        <button className="fm-secondary" data-testid="fm-markets-book-close" id="fm-markets-book-close" onClick={onClose}>
          {L.markets.close}
        </button>
      }
    >
      <div className="fm-book">
        <div className="fm-book-col">
          <div className="fm-book-head">
            <span>{L.markets.bids}</span>
            <span>Size</span>
          </div>
          {Array.from({ length: 20 }, (_, i) => (
            <div className="fm-book-row bid" key={i}>
              <span>{formatCents(p - (i + 1) * tick)}</span>
              <span>{sizes[i]}</span>
            </div>
          ))}
        </div>
        <div className="fm-book-col">
          <div className="fm-book-head">
            <span>{L.markets.asks}</span>
            <span>Size</span>
          </div>
          {Array.from({ length: 20 }, (_, i) => (
            <div className="fm-book-row ask" key={i}>
              <span>{formatCents(p + (i + 1) * tick)}</span>
              <span>{sizes[20 + i]}</span>
            </div>
          ))}
        </div>
      </div>
    </Sheet>
  );
}

function Watchlist() {
  useMarket();
  const ref = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: market.symbols.length, getScrollElement: () => ref.current, estimateSize: () => 56, overscan: 4 });
  return (
    <div className="fm-watchlist" ref={ref} data-testid="fm-markets-watchlist" id="fm-markets-watchlist">
      <div style={{ height: v.getTotalSize(), position: "relative" }}>
        {v.getVirtualItems().map((it) => {
          const k = it.index;
          const s = market.symbols[k]!;
          const cents = market.shown[k]!;
          const dir = cents > market.prevShown[k]! ? "up" : cents < market.prevShown[k]! ? "down" : "";
          return (
            <button
              key={it.key}
              className={`fm-wrow${k === market.selected ? " on" : ""}`}
              data-fm-row=""
              style={{ transform: `translateY(${it.start}px)`, height: 56 }}
              data-testid={`fm-markets-row-${s.symbol}`}
              id={`fm-markets-row-${s.symbol}`}
              onClick={() => selectSymbol(k)}
            >
              <span className="fm-wrow-sym">
                <strong data-fm-label="">{s.symbol}</strong>
                <span className="fm-muted">{s.name}</span>
              </span>
              <Sparkline values={market.spark[k]!} />
              <span className="fm-wrow-px">
                <span className={`fm-num ${dir}`}>{formatCents(cents)}</span>
                <span className={`fm-chg ${cents >= s.startCents ? "up" : "down"}`}>{formatChange(cents, s.startCents)}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

let currentTf: Timeframe = "1D";
function loadSeries(tf: Timeframe): void {
  currentTf = tf;
  market.tf = tf;
  const sym = market.symbols[market.selected];
  if (!sym) return;
  cached(`c:${sym.symbol}:${tf}`, () => getCandles(sym.symbol, tf)).then(
    (c) => {
      if (currentTf === tf && market.symbols[market.selected] === sym) market.setCandles(c.map((x) => x.slice() as Candle));
    },
    () => {},
  );
}
function selectSymbol(k: number): void {
  if (k === market.selected) return;
  market.select(k);
  loadSeries(market.tf);
}

export function Markets() {
  useMarket();
  const [book, setBook] = useState(false);
  const [polls, setPolls] = useState(0);
  const [tf, setTf] = useState<Timeframe>(market.tf);

  useEffect(() => {
    market.start();
    let live = true;
    cached("symbols", getSymbols).then((symbols) => {
      if (!live) return;
      const first = !market.ready;
      market.load(symbols);
      if (first || market.candles.length === 0) loadSeries(market.tf);
      market.catchUp();
    }, () => {});
    return () => {
      live = false;
      market.stop();
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => {
      getQuotes(market.n < 0 ? 0 : market.n).then(() => setPolls((p) => p + 1), () => {});
    }, 2000);
    return () => clearInterval(id);
  }, []);

  const s = market.symbols[market.selected];
  const p = market.price();
  const flash = market.lastDir === "flat" ? "" : `flash-${market.lastDir}-${market.n & 1}`;
  return (
    <div className={`fm-markets${settings.chart === "svg" ? " svg" : ""}`}>
      <section className="fm-mk-head">
        <div>
          <strong className="fm-mk-sym">{s?.symbol ?? "—"}</strong>
          <span className="fm-muted fm-mk-name">{s?.name ?? ""}</span>
        </div>
        <div className="fm-mk-right">
          <span className={`fm-mk-price ${flash}`} data-testid="fm-markets-price" id="fm-markets-price">
            {s ? formatCents(p) : "—"}
          </span>
          <span className={`fm-chg ${s && p >= s.startCents ? "up" : "down"}`}>{s ? formatChange(p, s.startCents) : ""}</span>
          <span className="fm-muted fm-mk-polls">{fill(L.markets.polls, { n: polls })}</span>
        </div>
      </section>
      <div className="fm-tabs" role="tablist">
        {TIMEFRAMES.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tf === t}
            className={`fm-tab${tf === t ? " on" : ""}`}
            data-testid={`fm-markets-tf-${t}`}
            id={`fm-markets-tf-${t}`}
            onClick={() => {
              setTf(t);
              loadSeries(t);
            }}
          >
            {t}
          </button>
        ))}
        <button className="fm-tab fm-book-btn" data-testid="fm-markets-book-open" id="fm-markets-book-open" onClick={() => setBook(true)}>
          {L.markets.openBook}
        </button>
      </div>
      {settings.chart === "svg" ? <SvgChart /> : <CanvasChart />}
      <h2 className="fm-section-title fm-wl-title">{L.markets.watchlist}</h2>
      <Watchlist />
      {book ? <OrderBook onClose={() => setBook(false)} /> : null}
    </div>
  );
}
