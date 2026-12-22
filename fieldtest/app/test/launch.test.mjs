import assert from "node:assert/strict";
import { test } from "node:test";

async function launch(t, search, injected) {
  const window = { __fmLaunchToken: injected };
  const location = new URL("https://store.example/start?" + search + "#cart");
  const state = { key: "checkout" };
  const writes = [];
  const history = {
    state,
    replaceState(value, _, url) {
      assert.equal(value, state);
      location.href = new URL(url, location).href;
      writes.push(location.href);
    },
  };
  for (const [k, value] of Object.entries({ window, location, history, __FM_BUILD__: "sdk", __FM_BUILD_ID__: "test" })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value });
    t.after(() => saved ? Object.defineProperty(globalThis, k, saved) : delete globalThis[k]);
  }
  const { settings } = await import("../src/settings.ts?" + encodeURIComponent(t.name));
  return { settings, location, writes, window };
}

test("launch consumes the project token before telemetry or the router sees the URL", async (t) => {
  const { settings, location, writes } = await launch(t, "fmRun=mobile&fmToken=demo%2B1&fmToken=again&keep=a&keep=b");
  assert.equal(settings.token, "demo+1");
  assert.equal(settings.run, "mobile");
  assert.deepEqual(writes, ["https://store.example/start?fmRun=mobile&keep=a&keep=b#cart"]);
  assert.equal(location.searchParams.has("fmToken"), false);
});

test("launch without a token leaves history alone", async (t) => {
  const { settings, writes } = await launch(t, "fmRun=unchanged");
  assert.equal(settings.token, "shop-dev-token");
  assert.deepEqual(writes, []);
});

test("the harness supplies the token once without putting it in the URL", async (t) => {
  const { settings, location, writes, window } = await launch(t, "fmRun=local", "mock-project");
  assert.equal(settings.token, "mock-project");
  assert.equal("__fmLaunchToken" in window, false);
  assert.equal(location.search, "?fmRun=local");
  assert.deepEqual(writes, []);
});
