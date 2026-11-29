import { afterEach, describe, expect, it } from "vitest";
import { readStoredSession } from "../session-store.js";
import { SessionManager } from "./session-manager.js";

const KEY = "traceway:session:test";
let managers: SessionManager[] = [];

function visibility(state: "hidden" | "visible"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** A page of the app: what the replay does when the tab is hidden is `onHidden`. */
function page(onHidden: (manager: SessionManager) => void = () => {}): SessionManager {
  const manager: SessionManager = new SessionManager({
    storeKey: KEY,
    onStart: () => {},
    onEnd: () => {},
    onHidden: () => onHidden(manager),
    onVisible: () => {},
  });
  managers.push(manager);
  manager.start();
  return manager;
}

afterEach(() => {
  for (const manager of managers) manager.stop();
  managers = [];
  visibility("visible");
  sessionStorage.clear();
});

describe("SessionManager", () => {
  it("a hidden tab the browser discards continues its session on reload, with the next segment index (js-r6)", () => {
    // Streaming, the replay uploads the segment in progress when the tab is hidden, which takes a segment index.
    const first = page((manager) => manager.nextSegmentIndex());
    const id = first.currentId();
    visibility("hidden");
    expect(readStoredSession(KEY)).toMatchObject({ id, segmentIndex: 1 });
    expect(readStoredSession(KEY)!.closedAtMs).toBeTypeOf("number");
    // Buffering, a segment that rotates while the tab is hidden takes one too.
    first.nextSegmentIndex();
    expect(readStoredSession(KEY)!.closedAtMs).toBeTypeOf("number");

    // The browser discards the page without a pagehide; the tab is loaded again.
    first.stop();
    const reloaded = page();
    expect(reloaded.currentId()).toBe(id);
    expect(reloaded.nextSegmentIndex()).toBe(2);
  });

  it("a visible page keeps its session marked open, so a duplicated tab starts its own", () => {
    const first = page((manager) => manager.nextSegmentIndex());
    visibility("hidden");
    visibility("visible");
    first.nextSegmentIndex();
    expect(readStoredSession(KEY)!.closedAtMs).toBeUndefined();
    // The duplicate copies the session storage of a page that is still alive.
    const duplicate = page();
    expect(duplicate.currentId()).not.toBe(first.currentId());
  });
});
