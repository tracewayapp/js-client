#!/usr/bin/env node
// The JavaScript half of the SDK, end to end, without a device: the built package runs in Node with a stand-in
// for React Native (see react-native.mjs), plays a short journey of the demo app and sends it to a Traceway
// instance. Then `verify.mjs` reads it back.
//
//   node --import ./node-smoke/register.mjs node-smoke/run.mjs --url http://127.0.0.1:18282 --token <project token> \
//     --run <run id> --fixture http://127.0.0.1:18390 [--stream]
import { XMLHttpRequest } from "./xhr.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith("--"))
      pairs.push([arg.slice(2), all[i + 1] === undefined || all[i + 1].startsWith("--") ? "1" : all[i + 1]]);
    return pairs;
  }, []),
);
globalThis.XMLHttpRequest = XMLHttpRequest;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (url) =>
  new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => resolve(0);
    xhr.send();
  });

const traceway = await import("@tracewayapp/react-native");
const { emitNative, pendingUploads, Platform } = await import("react-native");

// What React Native's Android networking does with a request body: text that says it is gzipped is compressed
// there, and a binary body loses the header.
if (Platform.OS === "android") {
  const { gzipSync } = await import("node:zlib");
  const plain = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    const headers = { ...init.headers };
    const name = Object.keys(headers).find((key) => key.toLowerCase() === "content-encoding");
    if (!name || headers[name] !== "gzip") return plain(url, init);
    if (typeof init.body === "string") return plain(url, { ...init, headers, body: gzipSync(init.body) });
    delete headers[name];
    return plain(url, { ...init, headers });
  };
}

traceway.init({
  token: args.token,
  baseUrl: args.url,
  debug: true,
  environment: "e2e",
  recordAllSessions: args.stream === "1",
  propagateTraceHeaderCorsUrls: [args.fixture],
  exportDelayMs: 200,
});
console.log(`session ${traceway.currentSessionId()} instance ${traceway.getInstanceId()}`);
traceway.setAttribute("e2e.run", args.run);

traceway.recordNavigation("/home", "push", undefined, "/home");
emitNative("TracewayTap", { x: 180, y: 420, selector: 'ReactViewGroup[key="open-catalog"]', tag: "ReactViewGroup", text: "Browse the catalog" });
traceway.recordNavigation("/catalog", "push", undefined, "/catalog");
emitNative("TracewayTap", { x: 180, y: 200, selector: 'ReactViewGroup[key="product-1"]', tag: "ReactViewGroup", text: "Product 1" });
traceway.recordNavigation("/catalog/1", "push", undefined, "/catalog/:id");
emitNative("TracewayTap", { x: 180, y: 600, selector: 'ReactViewGroup[key="buy-now"]', tag: "ReactViewGroup", text: "Buy now" });
traceway.recordNavigation("/checkout", "push", undefined, "/checkout");
await sleep(300);

console.info("Diagnostics: a console line");
traceway.log("Diagnostics: a log() line", "warn", { source: "demo" });
traceway.recordAction("diagnostics", "breadcrumbs_pressed", { at: Date.now() });
traceway.track("diagnostics_event", { screen: "diagnostics" });
traceway.captureMessage("Diagnostics: a message");
traceway.count("demo.smoke_run");

console.log("GET /status/200 →", await get(`${args.fixture}/status/200`));
const checkout = traceway.startInteraction("checkout", { gift: false });
console.log("GET /status/500 →", await checkout.run(() => get(`${args.fixture}/status/500`)));
checkout.end(true);

try {
  JSON.parse("{not json");
} catch (error) {
  traceway.captureException(error, { "checkout.step": "parse" });
}
await sleep(500);
await traceway.flush(10_000);
await pendingUploads();
await traceway.shutdown();
await pendingUploads();
console.log("done");
