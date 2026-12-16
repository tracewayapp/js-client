import { createMemoryHistory, createRouter } from "vue-router";
import { describe, expect, it, vi } from "vitest";

const setRoute = vi.hoisted(() => vi.fn());
vi.mock("@tracewayapp/frontend", () => ({ setRoute }));

import { trackRouter } from "./track-router.js";

describe("trackRouter", () => {
  it("keeps the active route when a navigation guard cancels a transition", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: {} },
        { path: "/orders/:id", component: {}, beforeEnter: () => false },
      ],
    });
    trackRouter(router);
    await router.push("/");
    await router.push("/orders/42");
    expect(router.currentRoute.value.path).toBe("/");
    expect(setRoute).toHaveBeenLastCalledWith("/");
  });

  it("reports the deepest matched route pattern", () => {
    let guard: (to: { matched?: Array<{ path: string }> }) => void = () => {};
    trackRouter({ afterEach: (g) => (guard = g) });
    guard({ matched: [{ path: "/orders" }, { path: "/orders/:id" }] });
    expect(setRoute).toHaveBeenLastCalledWith("/orders/:id");
    guard({ matched: [] });
    expect(setRoute).toHaveBeenLastCalledWith(null);
  });
});
