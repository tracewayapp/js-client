import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import {
  badgeImage,
  cached,
  getCategories,
  fixtureUrl,
  getDeals,
  getHero,
  getProduct,
  getProducts,
  heroImage,
  productImage,
  productSrcSet,
  type Category,
  type Hero as HeroSlide,
  type Product,
} from "../data";
import { fill, L } from "../labels";
import { gridImageDecoded, heroDecoded, onDecoded } from "../markers";
import { formatCents } from "../rng";
import { Stars, useDesktop } from "../components/ui";

/** The first page number of `/fx/api/products`. */
export const FIRST_PAGE = 0;

const HERO_COUNT = 8;
const heroSlides = (h: HeroSlide[] | null) =>
  h && h.length ? h.slice(0, HERO_COUNT) : Array.from({ length: HERO_COUNT }, (_, i) => ({ id: i + 1, title: "", subtitle: "", image: "" }));

function Hero() {
  const ref = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<HeroSlide[] | null>(null);
  useEffect(() => {
    let live = true;
    cached("hero", getHero).then((h) => live && setData(h), () => {});
    return () => {
      live = false;
    };
  }, []);
  const slides = heroSlides(data);
  const [index, setIndex] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval>>();

  const schedule = useCallback(() => {
    clearInterval(timer.current);
    timer.current = setInterval(() => {
      const el = ref.current;
      if (!el || el.clientWidth === 0) return;
      const next = (Math.round(el.scrollLeft / el.clientWidth) + 1) % HERO_COUNT;
      el.scrollTo({ left: next * el.clientWidth, behavior: "smooth" });
    }, 4000);
  }, []);
  useEffect(() => {
    schedule();
    return () => clearInterval(timer.current);
  }, [schedule]);

  const onScroll = () => {
    const el = ref.current;
    if (!el || el.clientWidth === 0) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    if (i !== index) setIndex(i);
  };
  const firstImg = useCallback((img: HTMLImageElement | null) => onDecoded(img, heroDecoded), []);

  return (
    <section className="fm-hero" aria-label="Featured">
      <div className="fm-hero-track" ref={ref} data-testid="fm-home-hero" id="fm-home-hero" onScroll={onScroll} onPointerDown={schedule}>
        {slides.map((slide, i) => (
          <div className="fm-hero-slide" key={i} aria-label={`Slide ${i + 1} of ${HERO_COUNT}`}>
            <img
              ref={i === 0 ? firstImg : undefined}
              src={slide.image ? fixtureUrl(slide.image) : heroImage(i + 1)}
              width={1600}
              height={900}
              alt=""
              loading={i === 0 ? "eager" : "lazy"}
              decoding="async"
              draggable={false}
            />
            <div className="fm-hero-text">
              <strong>{slide.title}</strong>
              <span>{slide.subtitle}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="fm-dots" aria-hidden="true">
        {slides.map((_, i) => (
          <span key={i} className={i === index ? "on" : ""} />
        ))}
      </div>
    </section>
  );
}

function Chips({ categories, selected, onSelect }: { categories: Category[]; selected: number | null; onSelect: (i: number | null) => void }) {
  return (
    <div className="fm-chips" role="tablist" aria-label="Categories">
      {categories.slice(0, 12).map((c, i) => (
        <button
          key={c.id}
          role="tab"
          aria-selected={selected === i}
          className={`fm-chip${selected === i ? " on" : ""}`}
          data-testid={`fm-home-chip-${i}`}
          id={`fm-home-chip-${i}`}
          onClick={() => onSelect(selected === i ? null : i)}
        >
          {c.name}
        </button>
      ))}
    </div>
  );
}

interface DealCard {
  product: Product;
  pct: number;
  badge: string;
}

function loadDeals(): Promise<DealCard[]> {
  return cached("deals", async () => {
    const deals = await getDeals();
    const cards = await Promise.all(
      deals.slice(0, 20).map(async (d) => {
        const product = await cached(`p${d.productId}`, () => getProduct(d.productId));
        return { product, pct: d.discountPercent, badge: d.badge };
      }),
    );
    return cards;
  });
}

function Deals({ onOpen }: { onOpen: (id: number) => void }) {
  const [cards, setCards] = useState<DealCard[] | null>(null);
  useEffect(() => {
    let live = true;
    loadDeals().then((c) => live && setCards(c), () => live && setCards([]));
    return () => {
      live = false;
    };
  }, []);
  return (
    <section className="fm-section">
      <h2 className="fm-section-title">{L.home.deals}</h2>
      <div className="fm-deals" data-testid="fm-home-deals" id="fm-home-deals">
        {(cards ?? Array.from({ length: 6 }, () => null)).map((card, i) =>
          card ? (
            <button key={card.product.id} className="fm-deal" data-testid={`fm-home-deal-${i}`} id={`fm-home-deal-${i}`} onClick={() => onOpen(card.product.id)}>
              <span className="fm-deal-img">
                <img
                  src={productImage(card.product.id, 0, 320)}
                  srcSet={productSrcSet(card.product.id, 0, [160, 320])}
                  sizes="150px"
                  width={320}
                  height={320}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
                <span className="fm-deal-badge">
                  <img src={badgeImage(card.badge)} width={96} height={96} alt="" loading="lazy" draggable={false} />
                  <b>−{card.pct}%</b>
                </span>
              </span>
              <span className="fm-deal-title">{card.product.title}</span>
              <span className="fm-price">
                {formatCents(Math.round((card.product.priceCents * (100 - card.pct)) / 100))}
                <s>{formatCents(card.product.priceCents)}</s>
              </span>
            </button>
          ) : (
            <div key={`s${i}`} className="fm-deal fm-skeleton" />
          ),
        )}
      </div>
    </section>
  );
}

/* Product pages, kept per category so coming back to Home shows what was loaded. */
interface Pages {
  items: Product[];
  next: number;
  done: boolean;
  loading: boolean;
  total?: number;
}
const pagesByCategory = new Map<string, Pages>();

function useProductPages(category: number | null) {
  const key = category == null ? "all" : String(category);
  const [, bump] = useState(0);
  let state = pagesByCategory.get(key);
  if (!state) {
    state = { items: [], next: FIRST_PAGE, done: false, loading: false };
    pagesByCategory.set(key, state);
  }
  const loadMore = useCallback(() => {
    const s = pagesByCategory.get(key)!;
    if (s.loading || s.done) return;
    s.loading = true;
    bump((n) => n + 1);
    getProducts(s.next, category).then(
      (page) => {
        s.items = s.items.concat(page.items);
        s.next += 1;
        s.total = page.total ?? s.total;
        s.done = page.items.length < 40 || (s.total !== undefined && s.items.length >= s.total);
        s.loading = false;
        bump((n) => n + 1);
      },
      () => {
        s.loading = false;
        bump((n) => n + 1);
      },
    );
  }, [key, category]);
  useEffect(() => {
    if (state!.items.length === 0) loadMore();
  }, [key, loadMore, state]);
  return { state, loadMore };
}

function GridCell({ p, index, onOpen }: { p: Product; index: number; onOpen: (id: number) => void }) {
  const imgRef = useCallback((img: HTMLImageElement | null) => {
    if (index < 8) onDecoded(img, () => gridImageDecoded(index));
  }, [index]);
  const badge = p.badges?.find((b) => /new|sale/i.test(b));
  return (
    <button className="fm-cell" data-fm-row="" data-testid={`fm-home-product-${p.id}`} id={`fm-home-product-${p.id}`} onClick={() => onOpen(p.id)}>
      <span className="fm-cell-img">
        <img
          ref={imgRef}
          src={productImage(p.id, 0, 320)}
          srcSet={productSrcSet(p.id, 0, [160, 320])}
          sizes="(min-width: 900px) 240px, 50vw"
          width={320}
          height={320}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
        />
        {badge ? <span className={`fm-tag ${/new/i.test(badge) ? "new" : "sale"}`}>{/new/i.test(badge) ? L.home.new : L.home.sale}</span> : null}
      </span>
      <span className="fm-cell-title" data-fm-label="">{p.title}</span>
      <span className="fm-price">
        {formatCents(p.priceCents)}
        {p.compareAtCents && p.compareAtCents > p.priceCents ? <s>{formatCents(p.compareAtCents)}</s> : null}
      </span>
      <span className="fm-cell-rating">
        <Stars rating={p.rating} /> <span className="fm-muted">{fill(L.home.reviews, { n: p.reviewCount })}</span>
      </span>
    </button>
  );
}

function Grid({ category, title, onOpen }: { category: number | null; title: string; onOpen: (id: number) => void }) {
  const desktop = useDesktop();
  const cols = desktop ? 4 : 2;
  const gap = 12;
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, width: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const top = Math.round(r.top + window.scrollY);
      const width = Math.round(r.width);
      setBox((b) => (b.top === top && b.width === width ? b : { top, width }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(document.body);
    return () => ro.disconnect();
  }, []);

  const { state, loadMore } = useProductPages(category);
  const cellW = box.width > 0 ? (box.width - gap * (cols - 1)) / cols : 160;
  const rowH = Math.round(cellW + 116 + gap);
  const rows = Math.ceil(state.items.length / cols) + (state.done ? 0 : 1);
  const v = useWindowVirtualizer({
    count: rows,
    estimateSize: () => rowH,
    // Four rows beyond the screen: the first eight cells (FM_FULLY) stay mounted below the hero and the deals.
    overscan: 4,
    scrollMargin: box.top,
  });
  useEffect(() => {
    v.measure();
  }, [rowH, v]);

  const items = v.getVirtualItems();
  const last = items.length ? items[items.length - 1]!.index : 0;
  useEffect(() => {
    if (!state.done && !state.loading && last >= rows - 4) loadMore();
  }, [last, rows, state.done, state.loading, loadMore]);

  return (
    <section className="fm-section fm-grid-section">
      <h2 className="fm-section-title">{title}</h2>
      <div ref={ref} className="fm-grid" data-testid="fm-home-grid" id="fm-home-grid" style={{ height: v.getTotalSize() }}>
        {items.map((row) => {
          const start = row.index * cols;
          const cells = state.items.slice(start, start + cols);
          return (
            <div
              key={row.key}
              className="fm-grid-row"
              style={{ transform: `translateY(${row.start - box.top}px)`, height: rowH - gap, gridTemplateColumns: `repeat(${cols}, 1fr)`, gap }}
            >
              {cells.length
                ? cells.map((p, j) => <GridCell key={p.id} p={p} index={start + j} onOpen={onOpen} />)
                : Array.from({ length: cols }, (_, j) => <div key={j} className="fm-cell fm-skeleton" />)}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The selected chip, kept while the user is on other screens. */
let homeCategory: number | null = null;

export function Home() {
  const navigate = useNavigate();
  const [categories, setCategories] = useState<Category[]>([]);
  const [selected, setSelected] = useState<number | null>(homeCategory);
  useEffect(() => {
    let live = true;
    cached("categories", getCategories).then((c) => live && setCategories(c), () => {});
    return () => {
      live = false;
    };
  }, []);
  const open = useCallback((id: number) => navigate(`/product/${id}`), [navigate]);
  const select = (i: number | null) => {
    homeCategory = i;
    setSelected(i);
    // Show the chosen category's products: scroll so the grid's title sits under the top bar.
    requestAnimationFrame(() => {
      const title = document.querySelector(".fm-grid-section .fm-section-title");
      if (!title) return;
      const top = title.getBoundingClientRect().top + window.scrollY - 56 - 8;
      if (Math.abs(window.scrollY - top) > 4) window.scrollTo({ top, behavior: "smooth" });
    });
  };
  const cat = selected == null ? null : categories[selected] ?? null;
  return (
    <div className="fm-home">
      <Hero />
      <Chips categories={categories} selected={selected} onSelect={select} />
      <Deals onOpen={open} />
      <Grid key={cat ? cat.id : "all"} category={cat ? cat.id : null} title={cat ? cat.name : L.home.grid} onOpen={open} />
    </div>
  );
}

