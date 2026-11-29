// Hiding and showing the page (02-APP-SPEC.md §5.5 standard ending; journey steps background / foreground).
//
// Tried in the order AGENT-2 step 2.8 gives, on Chromium 151 new headless (Playwright 1.62.1), 2026-11-28:
//   (a) CDP Browser.setWindowBounds windowState "minimized": the window reports minimized, the page stays
//       "visible" and no visibilitychange fires (with and without the spec's background flags);
//   (b) a second page in the same context brought to the front: the first page stays "visible"; a new tab in the
//       same window cannot be made (Target.createTarget newWindow:false fails: "no browser is open");
//   (c) used: document.visibilityState and document.hidden are overridden on the document and a
//       visibilitychange event is dispatched, as tests/browser/compatibility.spec.ts simulates pagehide.
// With (c) the page keeps rendering while "hidden" (requestAnimationFrame keeps running, timers are not throttled),
// so anything the SDK would do because the browser really stopped the page is not exercised.
export const VISIBILITY_METHOD = "c: document.visibilityState override + dispatched visibilitychange";

export async function hidePage(page) {
  return page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    return { state: document.visibilityState, at: Date.now() };
  });
}

export async function showPage(page) {
  return page.evaluate(() => {
    delete document.visibilityState;
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
    return { state: document.visibilityState, at: Date.now() };
  });
}
