import { useEffect, useRef } from "react";
import { NavLink, Outlet, ScrollRestoration, useLocation, useNavigate } from "react-router-dom";
import { T } from "@telemetry";
import { marker, markReadyAfterFirstFrame } from "./markers";
import { cart, cartCount, toast, useStore } from "./store";
import { useDesktop } from "./components/ui";
import { L } from "./labels";

export function screenOf(path: string): string {
  if (path === "/" || path === "") return "home";
  if (path.startsWith("/product/")) return "product";
  if (path === "/checkout/done") return "success";
  const first = path.split("/")[1] ?? "";
  return ["markets", "feed", "checkout", "search", "more", "diag"].includes(first) ? first : "home";
}

const TITLES: Record<string, string> = {
  product: "Product",
  markets: L.markets.title,
  feed: L.feed.title,
  checkout: L.checkout.title,
  search: L.search.title,
  more: L.more.title,
  diag: L.diag.title,
  success: L.checkout.title,
};
const TAB_ROOTS = new Set(["home", "markets", "feed", "checkout"]);

let logSeq = 0;

function useScreenMarkers(): string {
  const { pathname } = useLocation();
  const screen = screenOf(pathname);
  const first = useRef(true);
  useEffect(() => {
    marker(`FM_SCREEN ${screen} ${Date.now()}`);
    // Check E-12: one platform log line per screen change.
    logSeq += 1;
    console.info(`FM log ${logSeq}`);
    T.screen(screen, pathname);
    if (first.current) {
      first.current = false;
      markReadyAfterFirstFrame();
    }
  }, [pathname, screen]);
  return screen;
}

function CartButton() {
  const lines = useStore(cart);
  const navigate = useNavigate();
  const n = cartCount(lines);
  return (
    <button className="fm-icon-btn fm-cart" data-testid="fm-home-cart" id="fm-home-cart" aria-label={`Cart, ${n} items`} onClick={() => navigate("/checkout")}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path d="M3 4h2l2.4 10.2a2 2 0 0 0 2 1.6h7.7a2 2 0 0 0 2-1.5L21 8H6.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
        <circle cx="10" cy="20" r="1.5" fill="currentColor" />
        <circle cx="17" cy="20" r="1.5" fill="currentColor" />
      </svg>
      {n > 0 ? <span className="fm-badge-count">{n}</span> : null}
    </button>
  );
}

function TopBar({ screen }: { screen: string }) {
  const navigate = useNavigate();
  const home = screen === "home";
  return (
    <header className="fm-topbar">
      {home ? (
        <button
          className="fm-logo"
          data-testid="fm-home-logo"
          id="fm-home-logo"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          aria-label={`${L.app.name}, back to top`}
        >
          <span className="fm-logo-mark">F</span>
          <span className="fm-logo-text">{L.app.name}</span>
        </button>
      ) : TAB_ROOTS.has(screen) ? (
        <span className="fm-logo fm-logo-small">
          <span className="fm-logo-mark">F</span>
        </span>
      ) : (
        <button className="fm-icon-btn" data-testid="fm-nav-back" id="fm-nav-back" aria-label={L.nav.back} onClick={() => navigate(-1)}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {home ? (
        <button className="fm-searchpill" data-testid="fm-home-search" id="fm-home-search" onClick={() => navigate("/search")}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
            <path d="M16 16l4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
          <span>{L.home.search}</span>
        </button>
      ) : (
        <h1 className="fm-topbar-title">{TITLES[screen] ?? ""}</h1>
      )}
      <CartButton />
    </header>
  );
}

const NAV = [
  { id: "fm-nav-home", to: "/", label: L.nav.home, icon: "M4 11l8-7 8 7v9h-5v-6H9v6H4z" },
  { id: "fm-nav-markets", to: "/markets", label: L.nav.markets, icon: "M4 19l5-6 4 3 7-9M15 7h5v5" },
  { id: "fm-nav-feed", to: "/feed", label: L.nav.feed, icon: "M5 6h14M5 12h14M5 18h9" },
  { id: "fm-nav-checkout", to: "/checkout", label: L.nav.checkout, icon: "M4 7h16v11H4zM4 11h16M8 15h3" },
  { id: "fm-nav-more", to: "/more", label: L.nav.more, icon: "M6 12h.01M12 12h.01M18 12h.01" },
];

function NavBar() {
  return (
    <nav className="fm-nav" aria-label="Main">
      {NAV.map((n) => (
        <NavLink key={n.id} to={n.to} end={n.to === "/"} className={({ isActive }) => `fm-nav-item${isActive ? " active" : ""}`} data-testid={n.id} id={n.id}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path d={n.icon} fill="none" stroke="currentColor" strokeWidth={n.id === "fm-nav-more" ? 3.2 : 1.8} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{n.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

function ToastHost() {
  const t = useStore(toast);
  if (!t) return null;
  return (
    <div className="fm-toast" role="status" key={t.id} data-testid="fm-toast">
      {t.text}
    </div>
  );
}

export function Shell() {
  const screen = useScreenMarkers();
  const desktop = useDesktop();
  return (
    <div className={`fm-app ${desktop ? "desktop" : "phone"} screen-${screen}`}>
      <TopBar screen={screen} />
      <NavBar />
      <main className="fm-main">
        <Outlet />
      </main>
      <ToastHost />
      <ScrollRestoration />
    </div>
  );
}
