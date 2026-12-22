/**
 * Snapshot of browser-visible context that's useful to attach to every
 * exception and session — the standard set of fields most observability
 * SDKs collect by default. Each call re-reads `window` / `navigator` so
 * attributes reflect the current state (e.g. URL changes after SPA
 * navigation).
 *
 * Returns an empty object on the server (no `window`).
 */
let size: string | undefined;

/** The window was resized: the next record reads its size again. */
export function forgetViewport(): void {
  size = undefined;
}

/**
 * The window's size in CSS pixels, `<width>x<height>`, as the mobile SDKs report theirs. Read once and kept until
 * `forgetViewport`: on a phone, and in a frame, `innerWidth` makes the browser lay the page out first, and this is
 * asked for with every console line, click and error.
 */
export function viewport(): string | undefined {
  if (size !== undefined) return size;
  try {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (Number.isFinite(w) && Number.isFinite(h)) size = `${w}x${h}`;
  } catch {
    // ignore
  }
  return size;
}

/** A same-tab navigation from an unreported page can put its URL in document.referrer. */
export function pageAttributes(includeReferrer = true): Record<string, string> {
  if (typeof window === "undefined") return {};

  const attrs: Record<string, string> = {};

  try {
    attrs.url = window.location.href;
    attrs.path = window.location.pathname;
  } catch {
    // ignore — sandboxed iframes can throw on location access
  }

  try {
    if (includeReferrer && document.referrer) attrs.referrer = document.referrer;
  } catch {
    // ignore
  }

  return attrs;
}

export function collectDefaultAttributes(entry = pageAttributes()): Record<string, string> {
  const attrs = { ...entry };
  if (typeof window === "undefined") return attrs;

  try {
    if (navigator.userAgent) attrs.userAgent = navigator.userAgent;
    if (navigator.language) attrs.language = navigator.language;
    if (navigator.platform) attrs.platform = navigator.platform;
  } catch {
    // ignore
  }

  const size = viewport();
  if (size) attrs.viewport = size;

  try {
    if (window.screen) {
      const sw = window.screen.width;
      const sh = window.screen.height;
      if (Number.isFinite(sw) && Number.isFinite(sh)) {
        attrs.screen = `${sw}x${sh}`;
      }
    }
  } catch {
    // ignore
  }

  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) attrs.timezone = tz;
  } catch {
    // ignore
  }

  return attrs;
}
