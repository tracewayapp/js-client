/**
 * The data client for the fixture API served by the gateway under `/fx/api/` (02-APP-SPEC.md §3.1), and the
 * image URLs under `/fx/img/` (§3.2). Requests go through the Telemetry seam's `fetch`, which looks up
 * `window.fetch` at call time, so the SDK's instrumentation (when present) sees them as it would in any app.
 */
import { T } from "@telemetry";
import { settings } from "./settings";

export interface Product {
  id: number;
  title: string;
  brand: string;
  categoryId: number;
  priceCents: number;
  compareAtCents: number | null;
  rating: number;
  reviewCount: number;
  badges: string[];
  imageCount: number;
}
export interface ProductDetail extends Product {
  description: string;
  sizes: string[];
  colours: Array<string | { name: string; hex?: string }>;
  stock: number;
}
export interface Review {
  /** A string such as "r17-0" (shared/fixtures-api.md). */
  id: string;
  author: string;
  avatarId: number;
  date: string;
  rating: number;
  text: string;
}
export interface Category {
  id: number;
  name: string;
}
export interface Deal {
  productId: number;
  discountPercent: number;
  badge: string;
}
export interface Hero {
  id: number;
  title: string;
  subtitle: string;
  image: string;
}
export interface FeedRow {
  index: number;
  type: string;
  [key: string]: unknown;
}
export interface SymbolInfo {
  symbol: string;
  name: string;
  seedIndex: number;
  startCents: number;
}
/** [t, open, high, low, close], prices in cents. */
export type Candle = [number, number, number, number, number];

export class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
  }
}

const api = (path: string) => `${settings.fixtures}/api${path}`;

export async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = api(path);
  const res = await T.fetch(url, init);
  if (!res.ok) throw new HttpError(res.status, url);
  return (await res.json()) as T;
}

/** A list from a response that is either the array itself or an object carrying it. */
function listOf<T>(body: unknown, ...keys: string[]): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === "object") {
    for (const k of [...keys, "items", "data", "results"]) {
      const v = (body as Record<string, unknown>)[k];
      if (Array.isArray(v)) return v as T[];
    }
  }
  return [];
}

function totalOf(body: unknown): number | undefined {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    for (const k of ["total", "count", "totalCount"]) if (typeof b[k] === "number") return b[k] as number;
  }
  return undefined;
}

export interface Page<T> {
  items: T[];
  total?: number;
}

export async function getProducts(page: number, category: number | null): Promise<Page<Product>> {
  const q = `page=${page}&size=40${category == null ? "" : `&category=${category}`}`;
  const body = await getJson<unknown>(`/products?${q}`);
  return { items: listOf<Product>(body, "products"), total: totalOf(body) };
}

export const getProduct = (id: number) => getJson<ProductDetail>(`/products/${id}`);

export async function getReviews(id: number, page: number): Promise<Page<Review>> {
  const body = await getJson<unknown>(`/products/${id}/reviews?page=${page}&size=50`);
  return { items: listOf<Review>(body, "reviews"), total: totalOf(body) };
}

export async function getCategories(): Promise<Category[]> {
  return listOf<Category>(await getJson<unknown>("/categories"), "categories");
}

export async function getDeals(): Promise<Deal[]> {
  const raw = listOf<Record<string, unknown>>(await getJson<unknown>("/deals"), "deals");
  return raw.map((d) => ({
    productId: Number(d.productId ?? d.id ?? d.product),
    discountPercent: Number(d.pct ?? d.discountPercent ?? d.discount ?? 0),
    badge: String(d.badge ?? "sale"),
  }));
}

export async function getHero(): Promise<Hero[]> {
  return listOf<Hero>(await getJson<unknown>("/hero"), "hero", "slides");
}

export const getTerms = () => getJson<{ title: string; text: string }>("/terms");

/** A path the API gives relative to the fixtures base (`img/hero/1/1600.jpg`). */
export const fixtureUrl = (rel: string) => `${settings.fixtures}/${rel.replace(/^\/+/, "")}`;

export async function getFeed(cursor: number): Promise<Page<FeedRow>> {
  const body = await getJson<unknown>(`/feed?cursor=${cursor}&size=100`);
  const rows = listOf<FeedRow>(body, "rows").map((r, i) => ({ ...r, index: typeof r.index === "number" ? r.index : cursor + i }));
  return { items: rows, total: totalOf(body) };
}

export async function getSymbols(): Promise<SymbolInfo[]> {
  return listOf<SymbolInfo>(await getJson<unknown>("/symbols"), "symbols");
}

export async function getCandles(symbol: string, tf: string): Promise<Candle[]> {
  return listOf<Candle>(await getJson<unknown>(`/candles?symbol=${encodeURIComponent(symbol)}&tf=${tf}`), "candles");
}

export const getQuotes = (since: number) => getJson<{ n: number; count: number }>(`/quotes?since=${since}`);

export async function searchProducts(q: string): Promise<Product[]> {
  return listOf<Product>(await getJson<unknown>(`/search?q=${encodeURIComponent(q)}`), "products");
}

export async function getPromos(q: string): Promise<string[]> {
  const raw = listOf<unknown>(await getJson<unknown>(`/promos?q=${encodeURIComponent(q)}`), "promos", "codes");
  return raw.map((p) => (typeof p === "string" ? p : String((p as Record<string, unknown>).code ?? (p as Record<string, unknown>).name ?? "")));
}

export async function getCountries(): Promise<string[]> {
  const raw = listOf<unknown>(await getJson<unknown>("/countries"), "countries");
  return raw.map((c) => (typeof c === "string" ? c : String((c as Record<string, unknown>).name ?? "")));
}

export async function placeOrder(form: unknown): Promise<string> {
  const body = await getJson<{ order: string }>("/checkout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(form),
  });
  return body.order;
}

export const failRequest = () => T.fetch(api("/fail/500"));
export const slowRequest = (ms: number) => T.fetch(api(`/slow?ms=${ms}`));

/* Images (§3.2). */
const img = (p: string) => `${settings.fixtures}/img${p}`;
export const productImage = (id: number, index: number, size: 160 | 320 | 800) => img(`/p/${id}/${index}/${size}.jpg`);
export const productSrcSet = (id: number, index: number, sizes: Array<160 | 320 | 800>) =>
  sizes.map((s) => `${productImage(id, index, s)} ${s}w`).join(", ");
export const heroImage = (n: number) => img(`/hero/${n}/1600.jpg`);
export const avatarImage = (n: number) => img(`/avatar/${n}/96.jpg`);
export const badgeImage = (name: string) => img(`/badge/${name}.png`);

/** Small cache so screens that come back show their data at once, as an app with a query cache would. */
const cache = new Map<string, Promise<unknown>>();
export function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load();
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}
