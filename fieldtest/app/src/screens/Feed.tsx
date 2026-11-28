import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { avatarImage, getFeed, productImage, type FeedRow } from "../data";
import { formatCents, formatChange } from "../rng";
import { fill, L } from "../labels";
import { Sparkline } from "../components/ui";

export const FEED_TOTAL = 10000;
const PAGE = 100;
const WEEK_EVERY = 50;

/* Pages of the feed, loaded by cursor as rows come into view. */
const pages = new Map<number, FeedRow[]>();
const inflight = new Map<number, Promise<void>>();
let refreshCount = 0;

function loadPage(p: number, force = false): Promise<void> {
  if (!force && pages.has(p)) return Promise.resolve();
  const running = inflight.get(p);
  if (running) return running;
  const job = getFeed(p * PAGE)
    .then((res) => {
      pages.set(p, res.items);
    })
    .finally(() => inflight.delete(p));
  inflight.set(p, job);
  return job;
}
const rowAt = (i: number): FeedRow | undefined => pages.get(Math.floor(i / PAGE))?.[i % PAGE];

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const typeOf = (r: FeedRow): string => str(r.type ?? r.kind).toLowerCase();
const isHeader = (i: number, r: FeedRow | undefined) => (r ? /header|section|week/.test(typeOf(r)) : i % WEEK_EVERY === 0);

function weekOf(i: number, r: FeedRow | undefined): string {
  const t = r ? str(r.label ?? r.title) : "";
  return t || fill(L.feed.header, { n: Math.floor(i / WEEK_EVERY) + 1 });
}

function RowBody({ r, expanded, onToggle }: { r: FeedRow; expanded: boolean; onToggle: () => void }) {
  const type = typeOf(r);
  const label = str(r.label ?? r.text ?? r.title);
  const time = str(r.time ?? r.timestamp);
  if (type === "shipment") {
    const pid = num(r.productId, r.index % 2000);
    const progress = Math.max(0, Math.min(100, num(r.progress, 0)));
    return (
      <div className="fm-feed-ship">
        <img src={productImage(pid, 0, 160)} width={64} height={64} alt="" loading="lazy" decoding="async" />
        <div className="fm-feed-main">
          <span className="fm-feed-line" data-fm-label="">
            {label}
          </span>
          <span className="fm-feed-line fm-muted">{str(r.detail)}</span>
          <span className="fm-progress">
            <span style={{ width: `${progress}%` }} />
          </span>
        </div>
      </div>
    );
  }
  if (type === "alert") {
    const cents = num(r.priceCents, 0);
    const bp = num(r.changeBp, 0);
    const spark = Array.isArray(r.spark) ? (r.spark as number[]) : [];
    return (
      <div className="fm-feed-alert">
        <div className="fm-feed-main">
          <span className="fm-feed-line" data-fm-label="">
            {label}
          </span>
          <span className="fm-feed-line fm-muted">
            <strong>{str(r.symbol)}</strong> <span className="fm-num">{formatCents(cents)}</span>{" "}
            <span className={`fm-chg ${bp >= 0 ? "up" : "down"}`}>{formatChange(10000 + bp, 10000)}</span>
          </span>
        </div>
        <Sparkline values={spark} width={72} />
        <span className="fm-muted fm-feed-time">{time}</span>
      </div>
    );
  }
  if (type === "message") {
    const lines = Array.isArray(r.lines) ? (r.lines as string[]) : [];
    return (
      <div className={`fm-feed-msg${expanded ? " open" : ""}`} onClick={onToggle} role="button" aria-expanded={expanded}>
        <img className="fm-avatar" src={avatarImage(num(r.avatarId, (r.index % 64) + 1))} width={40} height={40} alt="" loading="lazy" decoding="async" />
        <div className="fm-feed-main">
          <span className="fm-feed-line">
            <strong data-fm-label="">{label}</strong> <span className="fm-muted">{time}</span>
          </span>
          <p className="fm-feed-text">{lines.join(" ")}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="fm-feed-order">
      <span className={`fm-feed-icon ${str(r.icon)}`} aria-hidden="true">
        ●
      </span>
      <span className="fm-feed-line" data-fm-label="">
        {label}
      </span>
      <span className="fm-muted fm-feed-time">{time}</span>
    </div>
  );
}

export function Feed() {
  const ref = useRef<HTMLDivElement>(null);
  const [, bump] = useState(0);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [goto, setGoto] = useState("");
  const [status, setStatus] = useState(refreshCount ? `Refreshed ${refreshCount}×` : "");
  const activeHeader = useRef(0);

  const rangeExtractor = useCallback((range: Range) => {
    activeHeader.current = Math.floor(range.startIndex / WEEK_EVERY) * WEEK_EVERY;
    const next = new Set([activeHeader.current, ...defaultRangeExtractor(range)]);
    return [...next].sort((a, b) => a - b);
  }, []);

  const v = useVirtualizer({
    count: FEED_TOTAL,
    getScrollElement: () => ref.current,
    estimateSize: (i) => (i % WEEK_EVERY === 0 ? 36 : 72),
    overscan: 6,
    rangeExtractor,
  });
  const items = v.getVirtualItems();

  const first = items.length ? items[0]!.index : 0;
  const last = items.length ? items[items.length - 1]!.index : 0;
  useEffect(() => {
    const want = new Set<number>();
    for (let i = first; i <= last; i++) want.add(Math.floor(i / PAGE));
    want.add(Math.floor(activeHeader.current / PAGE));
    let live = true;
    for (const p of want) if (!pages.has(p)) loadPage(p).then(() => live && bump((n) => n + 1), () => {});
    return () => {
      live = false;
    };
  }, [first, last]);

  const jump = (i: number, align: "start" | "end") => v.scrollToIndex(Math.max(0, Math.min(FEED_TOTAL - 1, i)), { align });
  const refresh = () => {
    setStatus("Refreshing…");
    const visible = new Set(items.map((it) => Math.floor(it.index / PAGE)));
    Promise.all([...visible].map((p) => loadPage(p, true))).then(
      () => {
        refreshCount += 1;
        setStatus(`Refreshed ${refreshCount}×`);
        bump((n) => n + 1);
      },
      () => setStatus("Refresh failed"),
    );
  };

  return (
    <div className="fm-feed">
      <div className="fm-feed-tools">
        <button className="fm-secondary" data-testid="fm-feed-jump-start" id="fm-feed-jump-start" onClick={() => jump(0, "start")}>
          {L.feed.jumpStart}
        </button>
        <button className="fm-secondary" data-testid="fm-feed-jump-end" id="fm-feed-jump-end" onClick={() => jump(FEED_TOTAL - 1, "end")}>
          {L.feed.jumpEnd}
        </button>
        <form
          className="fm-feed-goto"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number.parseInt(goto, 10);
            if (Number.isFinite(n)) jump(n, "start");
          }}
        >
          <input
            type="text"
            inputMode="numeric"
            placeholder={L.feed.goTo}
            aria-label={L.feed.goTo}
            value={goto}
            onChange={(e) => setGoto(e.target.value.replace(/[^0-9]/g, ""))}
            data-testid="fm-feed-goto-field"
            id="fm-feed-goto-field"
          />
          <button type="submit" className="fm-secondary" data-testid="fm-feed-goto-go" id="fm-feed-goto-go">
            {L.feed.go}
          </button>
        </form>
        <button className="fm-secondary" data-testid="fm-feed-refresh" id="fm-feed-refresh" onClick={refresh}>
          {L.feed.refresh}
        </button>
      </div>
      {status ? <div className="fm-feed-status">{status}</div> : null}
      <div className="fm-feed-list" ref={ref} data-testid="fm-feed-list" id="fm-feed-list">
        <div style={{ height: v.getTotalSize(), position: "relative" }}>
          {items.map((it) => {
            const r = rowAt(it.index);
            const header = isHeader(it.index, r) && it.index % WEEK_EVERY === 0;
            const sticky = header && it.index === activeHeader.current;
            const style: CSSProperties = sticky ? { position: "sticky", top: 0, zIndex: 2 } : { position: "absolute", top: 0, left: 0, right: 0, transform: `translateY(${it.start}px)` };
            return (
              <div key={it.key} data-index={it.index} ref={v.measureElement} className={`fm-feed-row${header ? " header" : ""}`} data-fm-row="" style={style} data-testid={`fm-feed-row-${it.index}`} id={`fm-feed-row-${it.index}`}>
                {header ? (
                  <div className="fm-feed-week" data-fm-label="">
                    {weekOf(it.index, r)}
                  </div>
                ) : r ? (
                  <RowBody
                    r={r}
                    expanded={expanded.has(it.index)}
                    onToggle={() =>
                      setExpanded((s) => {
                        const n = new Set(s);
                        if (n.has(it.index)) n.delete(it.index);
                        else n.add(it.index);
                        return n;
                      })
                    }
                  />
                ) : (
                  <div className="fm-feed-skel fm-skeleton" />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
