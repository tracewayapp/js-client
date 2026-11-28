import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { avatarImage, cached, getProduct, getReviews, productImage, productSrcSet, type ProductDetail, type Review } from "../data";
import { formatCents } from "../rng";
import { addToCart, showToast } from "../store";
import { Stars } from "../components/ui";
import { FIRST_PAGE } from "./Home";
import { fill, L } from "../labels";

const COLOUR_HEX = ["#1f2933", "#f5f5f0", "#b23a48", "#2f6690", "#3a7d44", "#e0a526", "#7b5ea7", "#8d6e63"];

function colourOf(c: string | { name: string; hex?: string }, i: number): { name: string; hex: string } {
  if (typeof c === "string") return { name: c, hex: /^#[0-9a-f]{3,8}$/i.test(c) ? c : COLOUR_HEX[i % COLOUR_HEX.length]! };
  return { name: c.name, hex: c.hex ?? COLOUR_HEX[i % COLOUR_HEX.length]! };
}

function Gallery({ id, count }: { id: number; count: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const onScroll = () => {
    const el = ref.current;
    if (!el || el.clientWidth === 0) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    if (i !== index) setIndex(i);
  };
  return (
    <section className="fm-gallery-wrap">
      <div className="fm-gallery" ref={ref} onScroll={onScroll} data-testid="fm-product-gallery" id="fm-product-gallery">
        {Array.from({ length: count }, (_, i) => (
          <div className="fm-gallery-slide" key={i}>
            <img
              src={productImage(id, i, 800)}
              srcSet={productSrcSet(id, i, [320, 800])}
              sizes="(min-width: 900px) 560px, 100vw"
              width={800}
              height={800}
              alt={`Picture ${i + 1} of ${count}`}
              loading={i < 2 ? "eager" : "lazy"}
              decoding="async"
              draggable={false}
            />
          </div>
        ))}
      </div>
      <span className="fm-gallery-count">{fill(L.product.galleryCounter, { i: index + 1, total: count })}</span>
      <div className="fm-dots" aria-hidden="true">
        {Array.from({ length: count }, (_, i) => (
          <span key={i} className={i === index ? "on" : ""} />
        ))}
      </div>
    </section>
  );
}

function ReviewRow({ r, helpful, onHelpful }: { r: Review; helpful: boolean; onHelpful: () => void }) {
  return (
    <article className="fm-review" data-fm-row="">
      <img className="fm-avatar" src={avatarImage(r.avatarId)} width={48} height={48} alt="" loading="lazy" decoding="async" />
      <div className="fm-review-main">
        <div className="fm-review-head">
          <strong data-fm-label="">{r.author}</strong>
          <span className="fm-muted">{r.date}</span>
        </div>
        <Stars rating={r.rating} />
        <p className="fm-review-text">{r.text}</p>
        <button className={`fm-link-btn${helpful ? " on" : ""}`} data-testid={`fm-product-helpful-${r.id}`} id={`fm-product-helpful-${r.id}`} onClick={onHelpful}>
          {helpful ? `✓ ${L.product.helpful}` : L.product.helpful}
        </button>
      </div>
    </article>
  );
}

const reviewPages = new Map<number, { items: Review[]; next: number; done: boolean; loading: boolean }>();
/** Reviews the user marked helpful, kept while the product is open again later. */
const helpfulMarks = new Set<string>();

function Reviews({ id, total }: { id: number; total: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [, bump] = useState(0);
  const [helpful, setHelpful] = useState<Set<string>>(() => new Set(helpfulMarks));
  let s = reviewPages.get(id);
  if (!s) {
    s = { items: [], next: FIRST_PAGE, done: false, loading: false };
    reviewPages.set(id, s);
  }
  const load = useCallback(() => {
    const st = reviewPages.get(id)!;
    if (st.loading || st.done) return;
    st.loading = true;
    getReviews(id, st.next).then(
      (page) => {
        st.items = st.items.concat(page.items);
        st.next += 1;
        st.done = page.items.length < 50 || st.items.length >= (page.total ?? total);
        st.loading = false;
        bump((n) => n + 1);
      },
      () => {
        st.loading = false;
        bump((n) => n + 1);
      },
    );
  }, [id, total]);
  useEffect(() => {
    if (reviewPages.get(id)!.items.length === 0) load();
  }, [id, load]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const t = Math.round(el.getBoundingClientRect().top + window.scrollY);
      setTop((old) => (old === t ? old : t));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(document.body);
    return () => ro.disconnect();
  }, []);

  const count = s.items.length + (s.done ? 0 : 1);
  const v = useWindowVirtualizer({ count, estimateSize: () => 150, overscan: 3, scrollMargin: top });
  const items = v.getVirtualItems();
  const last = items.length ? items[items.length - 1]!.index : 0;
  useEffect(() => {
    if (!s!.done && last >= s!.items.length - 5) load();
  }, [last, load, s]);

  return (
    <section className="fm-section">
      <h2 className="fm-section-title">{L.product.reviews}</h2>
      <div ref={ref} className="fm-reviews" data-testid="fm-product-reviews" id="fm-product-reviews" style={{ height: v.getTotalSize() }}>
        {items.map((it) => {
          const r = s!.items[it.index];
          return (
            <div key={it.key} data-index={it.index} ref={v.measureElement} className="fm-vrow" style={{ transform: `translateY(${it.start - top}px)` }}>
              {r ? (
                <ReviewRow
                  r={r}
                  helpful={helpful.has(String(r.id))}
                  onHelpful={() =>
                    setHelpful((h) => {
                      const n = new Set(h);
                      const k = String(r.id);
                      if (n.has(k)) n.delete(k);
                      else n.add(k);
                      if (n.has(k)) helpfulMarks.add(k);
                      else helpfulMarks.delete(k);
                      return n;
                    })
                  }
                />
              ) : (
                <div className="fm-review fm-skeleton" style={{ height: 120 }} />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function ProductScreen() {
  const params = useParams();
  const id = Number(params.id);
  const [p, setP] = useState<ProductDetail | null>(null);
  const [size, setSize] = useState(-1);
  const [colour, setColour] = useState(-1);
  const [qty, setQty] = useState(1);
  const [more, setMore] = useState(false);
  useEffect(() => {
    let live = true;
    setP(null);
    cached(`p${id}`, () => getProduct(id)).then((d) => live && setP(d), () => {});
    return () => {
      live = false;
    };
  }, [id]);

  if (!p) return <div className="fm-product fm-loading">Loading…</div>;
  const sizes = (p.sizes ?? []).slice(0, 6);
  const colours = (p.colours ?? []).slice(0, 8).map(colourOf);
  const add = () => {
    addToCart({
      productId: p.id,
      title: p.title,
      priceCents: p.priceCents,
      qty,
      size: sizes[size],
      colour: colours[colour]?.name,
    });
    showToast(L.product.added);
  };
  return (
    <div className="fm-product">
      <div className="fm-product-top">
        <Gallery id={p.id} count={Math.max(1, Math.min(8, p.imageCount || 8))} />
        <section className="fm-summary">
          <span className="fm-brand">{p.brand}</span>
          <h2 className="fm-product-title">{p.title}</h2>
          <div className="fm-price fm-price-lg">
            {formatCents(p.priceCents)}
            {p.compareAtCents && p.compareAtCents > p.priceCents ? <s>{formatCents(p.compareAtCents)}</s> : null}
          </div>
          <div className="fm-cell-rating">
            <Stars rating={p.rating} /> <span className="fm-muted">{p.rating.toFixed(1)} · {fill(L.home.reviews, { n: p.reviewCount })}</span>
          </div>
          <div className={`fm-stock${p.stock > 0 ? "" : " out"}`}>{fill(L.product.stock, { n: p.stock })}</div>

          <h3 className="fm-label">{L.product.size}</h3>
          <div className="fm-options" role="radiogroup" aria-label="Size">
            {sizes.map((s, i) => (
              <button key={i} role="radio" aria-checked={size === i} className={`fm-opt${size === i ? " on" : ""}`} data-testid={`fm-product-size-${i}`} id={`fm-product-size-${i}`} onClick={() => setSize(i)}>
                {s}
              </button>
            ))}
          </div>
          <h3 className="fm-label">
            {L.product.colour}
            {colour >= 0 ? <span className="fm-muted fm-label-value">{colours[colour]!.name}</span> : null}
          </h3>
          <div className="fm-options" role="radiogroup" aria-label="Colour">
            {colours.map((c, i) => (
              <button
                key={i}
                role="radio"
                aria-checked={colour === i}
                aria-label={c.name}
                className={`fm-swatch${colour === i ? " on" : ""}`}
                style={{ background: c.hex }}
                data-testid={`fm-product-colour-${i}`}
                id={`fm-product-colour-${i}`}
                onClick={() => setColour(i)}
              />
            ))}
          </div>
          <h3 className="fm-label">{fill(L.product.quantity, { n: qty })}</h3>
          <div className="fm-stepper">
            <button data-testid="fm-product-qty-minus" id="fm-product-qty-minus" aria-label="Fewer" onClick={() => setQty((q) => Math.max(1, q - 1))}>
              −
            </button>
            <output aria-live="polite">{qty}</output>
            <button data-testid="fm-product-qty-plus" id="fm-product-qty-plus" aria-label="More" onClick={() => setQty((q) => Math.min(10, q + 1))}>
              +
            </button>
          </div>
        </section>
      </div>
      <section className="fm-section">
        <h2 className="fm-section-title">Description</h2>
        <p className={`fm-desc${more ? " open" : ""}`}>{p.description}</p>
        <button className="fm-link-btn" data-testid="fm-product-readmore" id="fm-product-readmore" onClick={() => setMore((m) => !m)}>
          {more ? L.product.readLess : L.product.readMore}
        </button>
      </section>
      <Reviews id={p.id} total={p.reviewCount} />
      <div className="fm-addbar">
        <span className="fm-price">{formatCents(p.priceCents * qty)}</span>
        <button className="fm-primary" data-testid="fm-product-add" id="fm-product-add" onClick={add}>
          {L.product.add}
        </button>
      </div>
    </div>
  );
}
