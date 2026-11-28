import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { productImage, searchProducts, type Product } from "../data";
import { formatCents } from "../rng";
import { recentSearches, rememberSearch, useStore } from "../store";
import { Stars } from "../components/ui";
import { L } from "../labels";

let lastQuery = "";
let lastResults: Product[] = [];

export function Search() {
  const navigate = useNavigate();
  const recents = useStore(recentSearches);
  const [q, setQ] = useState(lastQuery);
  const [results, setResults] = useState<Product[]>(lastResults);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const seq = useRef(0);

  const run = (text: string) => {
    clearTimeout(timer.current);
    const t = text.trim();
    if (!t) {
      setResults([]);
      lastResults = [];
      return;
    }
    // 250 ms after the last keystroke (02-APP-SPEC.md §2.6).
    timer.current = setTimeout(() => {
      const mine = ++seq.current;
      setBusy(true);
      searchProducts(t).then(
        (r) => {
          if (mine !== seq.current) return;
          lastResults = r.slice(0, 50);
          setResults(lastResults);
          setBusy(false);
        },
        () => mine === seq.current && setBusy(false),
      );
    }, 250);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const open = (p: Product) => {
    rememberSearch(q);
    navigate(`/product/${p.id}`);
  };
  return (
    <div className="fm-search">
      <form
        className="fm-search-bar"
        onSubmit={(e) => {
          e.preventDefault();
          rememberSearch(q);
          run(q);
        }}
      >
        <label className="fm-field-label" htmlFor="fm-search-field">
          {L.search.field}
        </label>
        <input
          type="search"
          autoFocus
          autoComplete="off"
          placeholder={L.search.field}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            lastQuery = e.target.value;
            run(e.target.value);
          }}
          data-testid="fm-search-field"
          id="fm-search-field"
        />
      </form>
      <h3 className="fm-label">{L.search.recent}</h3>
      <div className="fm-chips fm-recent" aria-label={L.search.recent}>
        {recents.map((r, i) => (
          <button
            key={r}
            className="fm-chip"
            data-testid={`fm-search-recent-${i}`}
            id={`fm-search-recent-${i}`}
            onClick={() => {
              setQ(r);
              lastQuery = r;
              run(r);
            }}
          >
            {r}
          </button>
        ))}
      </div>
      {busy ? <p className="fm-muted fm-search-status">Searching…</p> : null}
      {!busy && q.trim() && results.length === 0 ? <p className="fm-muted fm-search-status">{L.search.empty}</p> : null}
      <ul className="fm-results" data-testid="fm-search-results" id="fm-search-results">
        {results.map((p, i) => (
          <li key={p.id} data-fm-row="">
            <button className="fm-result" data-testid={`fm-search-result-${i}`} id={`fm-search-result-${i}`} onClick={() => open(p)}>
              <img src={productImage(p.id, 0, 160)} width={64} height={64} alt="" loading="lazy" decoding="async" />
              <span className="fm-result-main">
                <span className="fm-cell-title" data-fm-label="">
                  {p.title}
                </span>
                <span className="fm-cell-rating">
                  <Stars rating={p.rating} /> <span className="fm-muted">({p.reviewCount})</span>
                </span>
              </span>
              <span className="fm-price">{formatCents(p.priceCents)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
