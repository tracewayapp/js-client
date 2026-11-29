/**
 * App state that outlives a screen: the cart, the checkout form (it must keep what was typed while the user is on
 * another screen, 02-APP-SPEC.md §5.4 S6), recent searches and the toast.
 */
import { useSyncExternalStore } from "react";

export class Store<S> {
  private listeners = new Set<() => void>();
  constructor(private state: S) {}
  get = (): S => this.state;
  set = (next: S | ((s: S) => S)): void => {
    this.state = typeof next === "function" ? (next as (s: S) => S)(this.state) : next;
    for (const l of this.listeners) l();
  };
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
}

export function useStore<S>(store: Store<S>): S {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/* Cart. Starts with three fixed lines so every scenario finds the same basket at checkout. */
export interface CartLine {
  productId: number;
  title: string;
  priceCents: number;
  qty: number;
  size?: string;
  colour?: string;
}
export const INITIAL_CART: CartLine[] = [
  { productId: 5, title: "", priceCents: 0, qty: 1 },
  { productId: 11, title: "", priceCents: 0, qty: 1 },
  { productId: 23, title: "", priceCents: 0, qty: 1 },
];
export const cart = new Store<CartLine[]>(INITIAL_CART.map((l) => ({ ...l })));
export const cartCount = (lines: CartLine[]) => lines.reduce((n, l) => n + l.qty, 0);

export function addToCart(line: CartLine): void {
  cart.set((lines) => {
    const i = lines.findIndex((l) => l.productId === line.productId && l.size === line.size && l.colour === line.colour);
    if (i < 0) return [...lines, line];
    const next = lines.slice();
    next[i] = { ...next[i]!, qty: Math.min(99, next[i]!.qty + line.qty) };
    return next;
  });
}

export function setLineQty(index: number, qty: number): void {
  cart.set((lines) => lines.map((l, i) => (i === index ? { ...l, qty: Math.max(1, Math.min(99, qty)) } : l)));
}

/* Checkout form. */
export interface CheckoutForm {
  name: string;
  email: string;
  phone: string;
  account: boolean;
  password: string;
  address: string;
  city: string;
  postcode: string;
  country: string;
  date: string;
  window: number;
  door: boolean;
  gift: boolean;
  giftnote: string;
  card: string;
  expiry: string;
  cvv: string;
  cardname: string;
  savecard: boolean;
  tip: number;
  promo: string;
  promoApplied: string;
  termsAccepted: boolean;
  instructions: string;
  rating: number;
  notes: string;
}
export const EMPTY_FORM: CheckoutForm = {
  name: "",
  email: "",
  phone: "",
  account: false,
  password: "",
  address: "",
  city: "",
  postcode: "",
  country: "",
  date: "",
  window: -1,
  door: false,
  gift: false,
  giftnote: "",
  card: "",
  expiry: "",
  cvv: "",
  cardname: "",
  savecard: false,
  tip: 0,
  promo: "",
  promoApplied: "",
  termsAccepted: false,
  instructions: "",
  rating: 0,
  notes: "",
};
export const checkoutForm = new Store<CheckoutForm>({ ...EMPTY_FORM });
export function setField<K extends keyof CheckoutForm>(key: K, value: CheckoutForm[K]): void {
  checkoutForm.set((f) => ({ ...f, [key]: value }));
}

export const lastOrder = new Store<string | null>(null);

/* Recent searches: three to start with, so the chips are there on the first visit. */
export const recentSearches = new Store<string[]>(["lamp", "boots", "kettle"]);
export function rememberSearch(q: string): void {
  const t = q.trim().toLowerCase();
  if (!t) return;
  recentSearches.set((r) => [t, ...r.filter((x) => x !== t)].slice(0, 6));
}

/* Toast. */
export interface Toast {
  id: number;
  text: string;
}
export const toast = new Store<Toast | null>(null);
let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, ms = 3000): void {
  clearTimeout(toastTimer);
  toast.set({ id: ++toastSeq, text });
  toastTimer = setTimeout(() => toast.set(null), ms);
}
