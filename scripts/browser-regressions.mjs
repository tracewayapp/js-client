import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { crc32, deflateSync, gunzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { encodeServerToAgent } from "../packages/opamp/dist/index.mjs";

const bundle = await readFile(
  new URL("../packages/frontend/dist/traceway.iife.global.js", import.meta.url),
);
// A real router in a real browser, for the check that views are named without any code in the app.
const vendor = {
  "/vue.js": "../node_modules/vue/dist/vue.global.prod.js",
  "/vue-router.js": "../node_modules/vue-router/dist/vue-router.global.prod.js",
  "/rrweb.js": "../node_modules/rrweb/dist/rrweb.umd.min.cjs",
};
let document = { schemaVersion: 1 };
let failLogs = false;
let metricsStatus = 200;
const metricPayloads = [];
const logs = [];
const recordings = [];
const requests = [];
const server = createServer(async (req, res) => {
  if (req.url === "/sdk.js") {
    res.setHeader("Content-Type", "text/javascript");
    return res.end(bundle);
  }
  if (req.url === "/noise.png") {
    res.setHeader("Content-Type", "image/png");
    return res.end(png(600, 400, null));
  }
  if (req.url === "/picture.png") {
    res.setHeader("Content-Type", "image/png");
    return res.end(png(160, 120, [90, 160, 60]));
  }
  if (vendor[req.url]) {
    res.setHeader("Content-Type", "text/javascript");
    return res.end(await readFile(new URL(vendor[req.url], import.meta.url)));
  }
  if (req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = Buffer.concat(chunks);
    const wireBytes = body.length;
    if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
    requests.push({
      path: req.url,
      auth: req.headers.authorization,
      encoding: req.headers["content-encoding"],
      wireBytes,
      body: body.toString(),
    });
    if (req.url.endsWith("/opamp")) {
      const text = JSON.stringify(document);
      res.setHeader("Content-Type", "application/x-protobuf");
      return res.end(
        encodeServerToAgent({
          flags: 0,
          capabilities: 3,
          heartbeatIntervalSeconds: 300,
          remoteConfig: {
            configHash: createHash("sha256").update(text).digest(),
            configMap: {
              traceway: {
                body: new TextEncoder().encode(text),
                contentType: "application/json",
              },
            },
          },
        }),
      );
    }
    if (req.url.endsWith("/logs")) {
      if (failLogs) {
        // Down for longer than an export waits: the batch goes to the outbox. A 4xx would be dropped, as refused.
        res.statusCode = 503;
        res.setHeader("Retry-After", "60");
        return res.end();
      }
      const data = JSON.parse(body);
      for (const resource of data.resourceLogs ?? [])
        for (const scope of resource.scopeLogs ?? [])
          logs.push(...(scope.logRecords ?? []));
    }
    if (req.url.endsWith("/metrics")) {
      metricPayloads.push(JSON.parse(body));
      res.statusCode = metricsStatus;
      return res.end("{}");
    }
    if (req.url.endsWith("/recordings"))
      recordings.push(...JSON.parse(body).segments);
    res.setHeader("Content-Type", "application/json");
    return res.end("{}");
  }
  res.setHeader("Content-Type", "text/html");
  // A policy that allows the page's own scripts and no blob: workers.
  if (req.url === "/csp")
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
    );
  // A picture with enough detail for the browser to count it as the largest contentful paint.
  if (req.url === "/hero")
    return res.end(
      '<!doctype html><title>Traceway hero fixture</title><img src="/noise.png" width="600" height="400">' +
        '<button id="action">Action</button><script src="/sdk.js"></script>',
    );
  if (req.url === "/phone")
    return res.end(
      '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Traceway phone fixture</title>' +
        `<div id="grid" style="display:flex;flex-wrap:wrap">${'<div style="flex:1 1 90px;padding:4px"><span>cell</span></div>'.repeat(500)}</div>` +
        '<script src="/sdk.js"></script>',
    );
  if (req.url === "/masking")
    return res.end(
      '<!doctype html><title>Traceway mask fixture</title>' +
        '<p class="traceway-mask">masked-paragraph-secret</p>' +
        '<div class="traceway-mask"><img src="/masked-image-secret.png" width="40" height="30"></div>' +
        '<div class="traceway-mask"><iframe srcdoc="private inline note"></iframe></div>' +
        '<img id="preview" src="data:image/png;base64,cHJldmlldw==" data-lazy-src="data:image/png;base64,bGF6eQ==">' +
        '<style>.preview-card { background-image: url(data:image/png;base64,Y29sb3I=); color: blue; }' +
        ' .tick { background-image: url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27m3 8 3 3 7-7%27/%3E%3C/svg%3E"); }</style>' +
        '<img id="pixel" alt="inline-pixel" style="width:64px;height:48px" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">' +
        '<iframe srcdoc="&lt;img src=data:image/png;base64,Y2hpbGQ=&gt;"></iframe>' +
        '<div class="traceway-blank" style="width:120px;height:60px">blank-box-secret</div>' +
        '<p class="rr-mask">rr-mask-secret</p><p>visible-mask-fixture</p><script src="/sdk.js"></script>',
    );
  res.end(
    '<!doctype html><title>Traceway SDK regression fixture</title><h1>SDK regression fixture</h1><input id="secret"><button id="action">Action</button><script src="/sdk.js"></script>',
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

/** An opaque RGB PNG of one colour, or of noise without one. */
const png = (width, height, rgb) => {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = () =>
    Buffer.concat([Buffer.from([0]), rgb ? Buffer.from(Array.from({ length: width }, () => rgb).flat()) : randomBytes(width * 3)]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
/** Picture servers on other origins than the page: one sends CORS headers, as many CDNs do, one does not. */
const pictureServer = async (cors) => {
  const requests = [];
  const picture = png(120, 80, cors ? [20, 120, 220] : [220, 120, 20]);
  const host = createServer((req, res) => {
    requests.push({ path: req.url, origin: req.headers.origin ?? null });
    res.setHeader("Content-Type", "image/png");
    // Every load reaches the server, so the test can count them.
    res.setHeader("Cache-Control", "no-store");
    if (cors) res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(picture);
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  return { host, requests, origin: `http://127.0.0.1:${host.address().port}` };
};
const corsPictures = await pictureServer(true);
const plainPictures = await pictureServer(false);
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const init = async (options = {}) => {
  await page.goto(origin);
  await page.evaluate((options) => {
    Traceway.init(`browser@${location.origin}`, {
      captureResourceTiming: false,
      captureWebVitals: false,
      exportDelayMs: 60_000,
      ...options,
    });
  }, options);
  await page.evaluate(() => Traceway.refreshConfig());
};
const flush = () => page.evaluate(() => Traceway.flush());
const names = () => logs.map((log) => log.eventName);
const apply = async (next) => {
  document = next;
  await page.evaluate(() => Traceway.refreshConfig());
};
const check = async (name, run) => {
  await run();
  console.log(`PASS ${name}`);
};
try {
  await init();
  await check(
    "default destination preserves Traceway auth and session correlation",
    async () => {
      await page.evaluate(() =>
        Traceway.captureMessage("default-session-check"),
      );
      await flush();
      const session = await page.evaluate(() =>
        Traceway.getClient().currentSessionId(),
      );
      const sent = requests.filter((r) => r.path.endsWith("/logs"));
      assert(sent.length > 0);
      assert(
        sent.every(
          (r) => r.path === "/api/otel/v1/logs" && r.auth === "Bearer browser",
        ),
      );
      for (const request of sent) {
        const records = JSON.parse(request.body).resourceLogs.flatMap((r) =>
          r.scopeLogs.flatMap((s) => s.logRecords),
        );
        for (const record of records)
          assert.equal(
            record.attributes.find((a) => a.key === "session.id")?.value
              .stringValue,
            session,
            record.eventName,
          );
      }
    },
  );
  await check(
    "healthy defaults, stable baseline and error burst protection",
    async () => {
      const replayStart = recordings.length;
      await page.evaluate(() => Traceway.track("healthy-default-buffer"));
      await flush();
      assert(!names().includes("healthy-default-buffer"));
      assert.equal(recordings.length, replayStart);
      assert(names().includes("session.start"));
      await apply({ sessions: { baselineSampleRate: 1 } });
      const session = await page.evaluate(() =>
        Traceway.getClient().currentSessionId(),
      );
      await page.evaluate(() => Traceway.track("healthy-baseline"));
      await flush();
      assert(names().includes("healthy-baseline"));
      await init();
      assert.equal(
        await page.evaluate(() => Traceway.getClient().currentSessionId()),
        session,
      );
      await page.evaluate(() => Traceway.track("healthy-baseline-reload"));
      await flush();
      assert(names().includes("healthy-baseline-reload"));
      assert.equal(recordings.length, replayStart);
      await apply({ sessions: { baselineSampleRate: 0 } });
      const errorStart = logs.filter(
        (log) => log.eventName === "exception",
      ).length;
      await page.evaluate(() => {
        const error = new Error("burst");
        for (let i = 0; i < 100; i++) Traceway.captureException(error);
      });
      await flush();
      assert.equal(
        logs.filter((log) => log.eventName === "exception").length - errorStart,
        1,
      );
      assert(recordings.length > replayStart);
      const clips = recordings.length;
      await page.evaluate(() =>
        Traceway.captureException(new Error("within clip cooldown")),
      );
      await flush();
      assert.equal(
        logs.filter((log) => log.eventName === "exception").length - errorStart,
        2,
      );
      assert.equal(recordings.length, clips);
    },
  );
  await check(
    "capture cancellation takes effect in a running browser",
    async () => {
      await apply({
        captures: [
          {
            id: "cancel",
            until: new Date(Date.now() + 60_000).toISOString(),
            replay: true,
          },
        ],
      });
      await page.evaluate(() => Traceway.track("during-capture"));
      await flush();
      assert(names().includes("during-capture"));
      await apply({ captures: [] });
      await page.evaluate(() => Traceway.track("after-cancel"));
      await flush();
      assert(!names().includes("after-cancel"));
    },
  );
  await check(
    "new hard limits suppress buffered and queued exports",
    async () => {
      await page.evaluate(() => {
        Traceway.track("restricted-buffer");
        Traceway.captureMessage("restricted-queue");
      });
      await apply({ limits: { signals: { custom: "off", messages: "off" } } });
      await page.evaluate(() =>
        Traceway.captureException(new Error("flush restricted context")),
      );
      await flush();
      assert(!names().includes("restricted-buffer"));
      assert(!logs.some((log) => log.body?.stringValue === "restricted-queue"));
    },
  );
  await check(
    "real rrweb masks inputs after a remote privacy update",
    async () => {
      await apply({ replay: { maskAllInputs: false } });
      await page.locator("#secret").fill("before-mask-secret");
      await apply({ replay: { maskAllInputs: true } });
      await page.locator("#secret").fill("after-mask-secret");
      await page.waitForTimeout(5100);
      const start = recordings.length;
      await page.evaluate(() =>
        Traceway.captureException(new Error("mask check")),
      );
      await flush();
      assert(recordings.length > start, "expected a real rrweb clip");
      const body = JSON.stringify(recordings.slice(start));
      assert(!body.includes("after-mask-secret"));
      assert(!body.includes("before-mask-secret"));
    },
  );
  await check(
    "real rrweb masks traceway-mask text and images and blanks traceway-blank",
    async () => {
      const maskContext = await browser.newContext();
      const maskPage = await maskContext.newPage();
      maskPage.on("pageerror", (error) => errors.push(error.message));
      try {
        await maskPage.goto(`${origin}/masking`);
        await maskPage.evaluate(() =>
          Traceway.init(`browser@${location.origin}`, {
            captureResourceTiming: false,
            captureWebVitals: false,
            exportDelayMs: 60_000,
          }),
        );
        await maskPage.evaluate(() => Traceway.refreshConfig());
        await maskPage.evaluate(async () => {
          document.querySelector("iframe").srcdoc = "edited private inline note";
          document.querySelector("#preview").srcset = "data:image/png;base64,dXBkYXRl 2x";
          document.querySelector("p.rr-mask").after(document.createTextNode("updated public fixture"));
          const code = document.createElement("code");
          code.textContent = "initial public note";
          document.body.append(code);
          await new Promise(requestAnimationFrame);
          code.firstChild.data = "literal data:image/png example in application text";
          await new Promise(resolve => setTimeout(resolve, 50));
        });
        const session = await maskPage.evaluate(() =>
          Traceway.currentSessionId(),
        );
        await maskPage.evaluate(() =>
          Traceway.captureException(new Error("mask class check")),
        );
        await maskPage.evaluate(() => Traceway.flush());
        const clip = recordings.filter((r) => r.sessionId === session);
        assert(clip.length > 0, "expected a real rrweb clip");
        const body = JSON.stringify(clip);
        assert(body.includes("visible-mask-fixture"));
        assert(body.includes("updated public fixture"));
        assert(body.includes("literal data:image/png example in application text"));
        for (const original of ["private inline note", "cHJldmlldw==", "bGF6eQ==", "dXBkYXRl", "Y29sb3I=", "Y2hpbGQ=", "R0lGODlhAQAB"])
          assert(!body.includes(original), original);
        // A vector icon of the page's CSS is kept under every policy.
        assert(body.includes("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27"), "an svg icon was removed from the CSS");
        for (const secret of [
          "masked-paragraph-secret",
          "masked-image-secret",
          "blank-box-secret",
          "rr-mask-secret",
        ])
          assert(!body.includes(secret), secret);
        assert(body.includes("*".repeat("masked-paragraph-secret".length)));
        const elements = [];
        const walk = (node) => {
          if (node.type === 2) elements.push(node);
          for (const child of node.childNodes ?? []) walk(child);
        };
        for (const event of clip.flatMap((segment) => segment.events))
          if (event.type === 2) walk(event.data.node);
        const box = (tag, width, height) =>
          elements.some(
            (node) =>
              node.tagName === tag &&
              node.attributes.rr_width === width &&
              node.attributes.rr_height === height &&
              node.attributes.src === undefined &&
              node.childNodes.length === 0,
          );
        assert(box("div", "120px", "60px"), "traceway-blank is not a blocked box");
        assert(box("img", "40px", "30px"), "a masked image is not a blocked box");
        assert(box("img", "64px", "48px"), "an image whose data: source was removed did not keep its box");
      } finally {
        await maskContext.close();
      }
    },
  );
  await check("real Chromium thumbnails fall back to URL references in a playable segment above the image allowance", async () => {
    const previousConfig = document;
    document = { replay: { images: "always" } };
    try {
      for (const count of [1, 12]) {
        const photoContext = await browser.newContext();
        try {
          const tab = await photoContext.newPage();
          await tab.goto(origin);
          const session = await tab.evaluate(async (count) => {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 256;
            const ctx = canvas.getContext("2d");
            const pixels = ctx.createImageData(256, 256);
            for (let i = 0; i < pixels.data.length; i += 65536)
              crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
            for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255;
            ctx.putImageData(pixels, 0, 0);
            const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
            const url = URL.createObjectURL(blob);
            const lazyImage = async name => {
              const img = new Image();
              img.alt = name;
              document.body.append(img);
              await new Promise(requestAnimationFrame);
              img.src = url;
              await img.decode();
              await new Promise(requestAnimationFrame);
              if (img.width !== 256 || img.height !== 256) throw Error("fixture image has the wrong size");
            };
            if (count > 1) await lazyImage("lazy-before-cap");
            for (let i = 0; i < count; ++i) {
              const img = new Image();
              img.alt = "preview-" + i;
              img.src = url;
              await img.decode();
              document.body.append(img);
              await new Promise(requestAnimationFrame);
            }
            // Copies go into snapshots only: the first one has these pictures.
            Traceway.init({ token: "browser", baseUrl: location.origin, collection: { replay: { images: "always" } } });
            await Traceway.refreshConfig();
            await new Promise((resolve) => setTimeout(resolve, 300));
            if (count > 1) await lazyImage("lazy-after-cap");
            Traceway.captureException(new Error("image allowance fixture"));
            await Traceway.flush();
            URL.revokeObjectURL(url);
            return Traceway.currentSessionId();
          }, count);
          const clip = recordings.filter(segment => segment.sessionId === session);
          const body = JSON.stringify(clip);
          assert(body.includes("SDK regression fixture") && body.includes("preview-" + (count - 1)));
          const imageBytes = [...body.matchAll(/data:image\/jpeg;base64,[A-Za-z0-9+/=]+/g)]
            .reduce((total, match) => total + match[0].length, 0);
          console.log(`  ${count} photo(s): ${imageBytes} inline image bytes, ${Buffer.byteLength(body)} replay JSON bytes`);
          if (count === 1) assert(body.includes("data:image/jpeg;base64,"), "an affordable thumbnail should be recorded");
          else {
            // Over the allowance the segment loses its copies and keeps what "wifi" records: the URLs.
            assert(!body.includes("data:image/"), "image copies survived in a segment over its allowance");
            assert(body.includes("blob:" + origin), "the URL references of the pictures were removed with their copies");
            assert(!body.includes('"rr_width":"256px"'), "a picture that kept its URL was given a fixed box");
            const playback = await photoContext.newPage();
            await playback.addScriptTag({ url: origin + "/rrweb.js" });
            const events = clip.flatMap(segment => segment.events);
            const frame = await playback.evaluateHandle(events => {
              const player = new rrweb.Replayer(events, { root: document.body, showWarning: false });
              player.pause(events.at(-1).timestamp - events[0].timestamp + 1);
              return player.iframe;
            }, events);
            const replayFrame = await frame.asElement().contentFrame();
            await expect(replayFrame.getByRole("heading", { name: "SDK regression fixture" })).toBeVisible();
            for (const label of ["preview-11", "lazy-before-cap", "lazy-after-cap"])
              await expect(replayFrame.locator(`img[alt="${label}"]`)).toHaveAttribute("src", /^blob:/);
          }
        } finally {
          await photoContext.close();
        }
      }
    } finally {
      document = previousConfig;
    }
  });
  await check("real Chromium copies pictures of another origin whose server allows CORS, and keeps the others' URLs (web-002)", async () => {
    const previousConfig = document;
    document = { replay: { images: "always" } };
    const pictureContext = await browser.newContext();
    try {
      const tab = await pictureContext.newPage();
      tab.on("pageerror", (error) => errors.push(error.message));
      await tab.goto(origin);
      await tab.evaluate(async ({ allowed, refused }) => {
        for (const [alt, src] of [["cors-allowed", allowed], ["cors-refused", refused]]) {
          const img = new Image();
          img.alt = alt;
          img.src = src;
          await img.decode();
          document.body.append(img);
        }
        Traceway.init({ token: "browser", baseUrl: location.origin, collection: { replay: { images: "always" } } });
        await Traceway.refreshConfig();
      }, { allowed: `${corsPictures.origin}/photo.png`, refused: `${plainPictures.origin}/photo.png` });
      // The SDK loads each picture once more in CORS mode, which sends an Origin header; the page's own load did not.
      const corsReads = (server) => server.requests.filter((request) => request.origin === origin && request.path.endsWith(".png"));
      for (const start = Date.now(); Date.now() - start < 10_000; await tab.waitForTimeout(50))
        if (corsReads(corsPictures).length && corsReads(plainPictures).length) break;
      await tab.waitForTimeout(300);
      // A refused origin is not asked again: the browser logs every refused request on the console. A picture the
      // page adds gets its copy at the next snapshot, here the one a restart of the recorder takes.
      await tab.evaluate(async (src) => {
        const img = new Image();
        img.alt = "cors-refused-later";
        img.src = src;
        await img.decode();
        document.body.append(img);
      }, `${plainPictures.origin}/later.png`);
      document = { replay: { images: "always", maskAllInputs: false } };
      await tab.evaluate(() => Traceway.refreshConfig());
      await tab.waitForTimeout(1000);
      const session = await tab.evaluate(async () => {
        Traceway.captureException(new Error("cross-origin pictures"));
        await Traceway.flush();
        return Traceway.currentSessionId();
      });
      const clip = recordings.filter((segment) => segment.sessionId === session);
      assert(clip.length > 0, "expected a replay clip");
      const images = [];
      const walk = (node) => {
        if (node?.tagName === "img") images.push(node);
        for (const child of node?.childNodes ?? []) walk(child);
      };
      for (const event of clip.flatMap((segment) => segment.events)) {
        if (event.type === 2) walk(event.data.node);
        if (event.type === 3 && event.data.source === 0) for (const add of event.data.adds) walk(add.node);
      }
      const byAlt = (alt) => images.filter((node) => node.attributes.alt === alt);
      assert(byAlt("cors-allowed").length > 0 && byAlt("cors-refused").length > 0 && byAlt("cors-refused-later").length > 0);
      assert(
        clip.some((segment) => segment.events.some((event) => event.type === 2 && JSON.stringify(event).includes('"alt":"cors-refused-later"'))),
        "the restarted recording's snapshot has the later picture",
      );
      for (const node of byAlt("cors-allowed")) {
        assert.match(String(node.attributes.rr_dataURL), /^data:image\/(jpeg|png);base64,/, "no copy of a picture whose server allows CORS");
        assert.equal(node.attributes.src, `${corsPictures.origin}/photo.png`);
      }
      for (const node of [...byAlt("cors-refused"), ...byAlt("cors-refused-later")]) {
        assert.equal(node.attributes.rr_dataURL, undefined);
        assert.match(String(node.attributes.src), new RegExp("^" + plainPictures.origin));
      }
      assert(corsReads(corsPictures).length >= 1);
      assert.deepEqual(
        plainPictures.requests.filter((request) => request.path.endsWith(".png")),
        [
          { path: "/photo.png", origin: null },
          { path: "/photo.png", origin },
          { path: "/later.png", origin: null },
        ],
        "the page's two loads and one CORS read",
      );
      // The page's own images are as the page made them.
      assert.deepEqual(
        await tab.evaluate(() => [...document.images].map((img) => [img.alt, img.crossOrigin, img.complete && img.naturalWidth > 0])),
        [["cors-allowed", null, true], ["cors-refused", null, true], ["cors-refused-later", null, true]],
      );
    } finally {
      await pictureContext.close();
      document = previousConfig;
    }
  });
  await check("picture copies and segment compression run in the SDK's Worker, not on the page's main thread", async () => {
    const previousConfig = document;
    document = { replay: { images: "always" } };
    const workerContext = await browser.newContext();
    try {
      // What the page's main thread does with canvases, and what goes to Workers.
      await workerContext.addInitScript(() => {
        const counts = (window.__mainThread = { draw: 0, read: 0, encode: 0, workers: 0, ops: [] });
        const wrap = (proto, name, key) => {
          const original = proto[name];
          proto[name] = function (...args) {
            counts[key]++;
            return original.apply(this, args);
          };
        };
        wrap(CanvasRenderingContext2D.prototype, "drawImage", "draw");
        wrap(CanvasRenderingContext2D.prototype, "getImageData", "read");
        wrap(HTMLCanvasElement.prototype, "toDataURL", "encode");
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (message, transfer) {
          counts.ops.push(message?.op);
          return post.call(this, message, transfer);
        };
        const NativeWorker = Worker;
        window.Worker = function (...args) {
          counts.workers++;
          return new NativeWorker(...args);
        };
        window.Worker.prototype = NativeWorker.prototype;
      });
      const tab = await workerContext.newPage();
      tab.on("pageerror", (error) => errors.push(error.message));
      await tab.goto(origin);
      const session = await tab.evaluate(async (allowed) => {
        for (const [alt, src] of [["own-picture", "/picture.png"], ["cdn-picture", allowed]]) {
          const img = new Image();
          img.alt = alt;
          img.src = src;
          await img.decode();
          document.body.append(img);
        }
        Traceway.init({ token: "browser", baseUrl: location.origin, collection: { replay: { images: "always" } } });
        await Traceway.refreshConfig();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        Traceway.captureException(new Error("off the main thread"));
        await Traceway.flush();
        return Traceway.currentSessionId();
      }, `${corsPictures.origin}/worker.png`);
      const clip = recordings.filter((segment) => segment.sessionId === session);
      const body = JSON.stringify(clip);
      for (const alt of ["own-picture", "cdn-picture"])
        assert.match(body, new RegExp(`"alt":"${alt}"[^}]*"rr_dataURL":"data:image/jpeg;base64,`), `no copy of ${alt}`);
      const counts = await tab.evaluate(() => window.__mainThread);
      assert.deepEqual({ draw: counts.draw, read: counts.read, encode: counts.encode }, { draw: 0, read: 0, encode: 0 }, "pictures were drawn or encoded on the main thread");
      assert.equal(counts.workers, 1);
      assert(counts.ops.includes("picture") && counts.ops.includes("gzip"), JSON.stringify(counts.ops));
    } finally {
      await workerContext.close();
      document = previousConfig;
    }
  });
  await check("a replay opened at its end keeps what the page added after the snapshot next to a picture", async () => {
    // rrweb's player rebuilds the nodes a mutation adds in its virtual DOM when it seeks, where an <img> with
    // rr_dataURL throws, and the rest of that mutation is lost. The dashboard opens a replay at its last frame.
    const previousConfig = document;
    document = { replay: { images: "always" } };
    const seekContext = await browser.newContext();
    try {
      const tab = await seekContext.newPage();
      tab.on("pageerror", (error) => errors.push(error.message));
      await tab.goto(origin);
      const session = await tab.evaluate(async () => {
        Traceway.init({ token: "browser", baseUrl: location.origin, collection: { replay: { images: "always" } } });
        await Traceway.refreshConfig();
        // Recording, with its first snapshot taken.
        await new Promise((resolve) => setTimeout(resolve, 500));
        const canvas = document.createElement("canvas");
        canvas.width = 120;
        canvas.height = 80;
        const context = canvas.getContext("2d");
        context.fillStyle = "#3a7";
        context.fillRect(0, 0, 120, 80);
        const img = new Image();
        img.alt = "added-picture";
        img.src = URL.createObjectURL(await new Promise((resolve) => canvas.toBlob(resolve, "image/png")));
        await img.decode();
        const card = document.createElement("section");
        card.append(img, Object.assign(document.createElement("p"), { textContent: "added-after-snapshot" }));
        document.body.append(card);
        await new Promise((resolve) => setTimeout(resolve, 100));
        Traceway.captureException(new Error("open the replay at its end"));
        await Traceway.flush();
        return Traceway.currentSessionId();
      });
      const events = recordings.filter((segment) => segment.sessionId === session).flatMap((segment) => segment.events);
      assert(JSON.stringify(events).includes("added-after-snapshot"), "the added card was not recorded");
      const playback = await seekContext.newPage();
      await playback.addScriptTag({ url: origin + "/rrweb.js" });
      const frame = await playback.evaluateHandle((events) => {
        const player = new rrweb.Replayer(events, { root: document.body, showWarning: false });
        player.pause(events.at(-1).timestamp - events[0].timestamp + 1);
        return player.iframe;
      }, events);
      const replay = await frame.asElement().contentFrame();
      await expect(replay.getByText("added-after-snapshot")).toBeVisible();
      await expect(replay.locator('img[alt="added-picture"]')).toHaveCount(1);
    } finally {
      await seekContext.close();
      document = previousConfig;
    }
  });
  await check(
    "zero lookback does not upload a previous replay clip",
    async () => {
      const start = recordings.length;
      await apply({
        captures: [
          {
            id: "zero-replay",
            until: new Date(Date.now() + 60_000).toISOString(),
            lookbackSeconds: 0,
            replay: true,
          },
        ],
      });
      await flush();
      assert.equal(recordings.length, start);
      await apply({ captures: [] });
    },
  );
  await check("lookback survives three full page navigations", async () => {
    await page.evaluate(() => Traceway.track("page-a-context"));
    await init();
    await page.evaluate(() => Traceway.track("page-b-context"));
    await init();
    await page.evaluate(() =>
      Traceway.captureException(new Error("third page trigger")),
    );
    await flush();
    assert(names().includes("page-a-context"), "page A context was lost");
    assert(names().includes("page-b-context"), "page B context was lost");
  });
  await check("final streaming replay is uploaded on pagehide", async () => {
    await apply({ replay: { mode: "stream" } });
    await page.locator("#secret").fill("closing page");
    const start = recordings.length;
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pagehide")),
    );
    await flush();
    assert(recordings.length > start);
  });
  await init();
  await check(
    "outbox recovers without reloading or hiding the page",
    async () => {
      failLogs = true;
      await page.evaluate(() => Traceway.captureMessage("recover-online"));
      await flush();
      failLogs = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction(async () => {
        const db = await new Promise((resolve) => {
          const req = indexedDB.open("traceway");
          req.onsuccess = () => resolve(req.result);
        });
        return await new Promise((resolve) => {
          const req = db.transaction("outbox").objectStore("outbox").count();
          req.onsuccess = () => {
            db.close();
            resolve(req.result === 0);
          };
        });
      });
      assert(logs.some((log) => log.body?.stringValue === "recover-online"));
    },
  );
  await check(
    "external OTLP destination covers live, restored and retried data while control stays on Traceway",
    async () => {
      document = { schemaVersion: 1 };
      const telemetry = {
        url: origin + "/external",
        headers: { Authorization: "Bearer external-only" },
      };
      await init({ telemetry });
      const start = requests.length;
      await page.evaluate(() =>
        Traceway.track("external-buffer-before-navigation"),
      );
      await init({ telemetry });
      await page.evaluate(async () => {
        await fetch("/application-request");
        Traceway.captureException(new Error("external-trigger"));
      });
      await flush();
      assert(
        requests
          .slice(start)
          .some(
            (r) =>
              r.path === "/external/v1/logs" &&
              r.body.includes("external-buffer-before-navigation"),
          ),
      );
      await apply({ signals: { network: { mode: "stream" }, custom: { mode: "stream" } } });
      await page.evaluate(async () => {
        await fetch("/another-application-request");
      });
      await expect
        .poll(async () => {
          await flush();
          return requests
            .slice(start)
            .some((r) => r.path === "/external/v1/traces");
        })
        .toBe(true);
      failLogs = true;
      await page.evaluate(() => {
        Traceway.setAttribute("retry.context", "metadata-retry");
        Traceway.track("external-retry");
        Traceway.captureMessage("traceway-issue-retry");
      });
      await flush();
      const retryStart = requests.length;
      failLogs = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect
        .poll(() =>
          requests
            .slice(retryStart)
            .some(
              (r) =>
                r.path === "/external/v1/logs" &&
                r.body.includes("external-retry"),
            ),
        )
        .toBe(true);
      await expect
        .poll(() =>
          requests
            .slice(retryStart)
            .some(
              (r) =>
                r.path === "/api/otel/v1/logs" &&
                r.body.includes("metadata-retry"),
            ),
        )
        .toBe(true);
      assert(requests.slice(start).some(r => r.path === "/api/otel/v1/logs" && r.body.includes("external-trigger")));
      assert(!requests.slice(start).some(r => r.path === "/external/v1/logs" && r.body.includes("external-trigger")));
      assert(requests.slice(retryStart).some(r => r.path === "/api/otel/v1/logs" && r.body.includes("traceway-issue-retry")));
      const sent = requests.slice(start);
      assert(
        sent.some(
          (r) =>
            r.path === "/api/otel/v1/logs" &&
            r.body.includes("traceway.session.update"),
        ),
        "Traceway must receive session metadata to open replay",
      );
      const session = await page.evaluate(() =>
        Traceway.getClient().currentSessionId(),
      );
      for (const request of sent.filter(
        (r) => r.path.endsWith("/logs") || r.path.endsWith("/traces"),
      )) {
        const payload = JSON.parse(request.body);
        const records = payload.resourceLogs
          ? payload.resourceLogs.flatMap((r) =>
              r.scopeLogs.flatMap((s) => s.logRecords),
            )
          : payload.resourceSpans.flatMap((r) =>
              r.scopeSpans.flatMap((s) => s.spans),
            );
        for (const record of records)
          assert.equal(
            record.attributes.find((a) => a.key === "session.id")?.value
              .stringValue,
            session,
            record.eventName ?? record.name,
          );
      }
      assert(
        sent.some(
          (r) => r.path === "/api/otel/v1/opamp" && r.auth === "Bearer browser",
        ),
      );
      assert(
        sent
          .filter((r) => r.path.endsWith("/logs") || r.path.endsWith("/traces"))
          .every(
            (r) =>
              (r.path.startsWith("/external/") &&
                r.auth === "Bearer external-only") ||
              (r.path === "/api/otel/v1/logs" &&
                r.auth === "Bearer browser" &&
                JSON.parse(r.body).resourceLogs.every((resource) =>
                  resource.scopeLogs.every((scope) =>
                    scope.logRecords.every((log) =>
                      [
                        "session.start",
                        "session.end",
                        "traceway.session.update",
                        "exception",
                        "traceway.message",
                        "traceway.config.applied",
                        "traceway.trigger.fired",
                        "traceway.capture.started",
                        "traceway.collection.health",
                      ].includes(log.eventName),
                    ),
                  ),
                )),
          ),
      );
    },
  );
  await check(
    "collection budget survives reload and interaction context stays isolated",
    async () => {
      const budgetPage = await browser.newPage();
      try {
        const initialize = async () => {
          await budgetPage.goto(origin);
          await budgetPage.evaluate(() =>
            Traceway.init(`budget@${location.origin}`, {
              baselineSampleRate: 1,
              collectionLimits: { maxEvents: 2 },
              captureLogs: false,
              captureNavigation: false,
              captureUserActions: false,
              captureWebVitals: false,
              captureResourceTiming: false,
              sessionRecording: false,
              remoteConfig: false,
              exportDelayMs: 60000,
            }),
          );
        };
        await initialize();
        await budgetPage.evaluate(async () => {
          Traceway.track("budget-one");
          Traceway.track("budget-two");
          Traceway.track("budget-dropped");
          Traceway.captureException(new Error("budget-still-reports-errors"));
          await Traceway.flush();
        });
        assert(names().includes("budget-one"));
        assert(names().includes("budget-two"));
        assert(!names().includes("budget-dropped"));
        await initialize();
        await budgetPage.evaluate(async () => {
          Traceway.track("budget-after-reload");
          await Traceway.flush();
        });
        assert(!names().includes("budget-after-reload"));
      } finally {
        await budgetPage.close();
      }
      const interactionPage = await browser.newPage();
      try {
        await interactionPage.goto(origin);
        const result = await interactionPage.evaluate(async () => {
          Traceway.init(`interaction@${location.origin}`, {
            remoteConfig: false,
            baselineSampleRate: 1,
            sessionRecording: false,
            captureWebVitals: false,
            captureResourceTiming: false,
          });
          const checkout = Traceway.startInteraction("checkout");
          const search = Traceway.startInteraction("search");
          await checkout.run(() => fetch("/checkout"));
          await Promise.resolve();
          checkout.captureException(new Error("bound-checkout-error"));
          search.bind(() =>
            Traceway.captureException(new Error("bound-search-error")),
          )();
          Traceway.captureException(new Error("unrelated-error"));
          checkout.end();
          search.end();
          await Traceway.flush();
          return { checkout: checkout.traceId, search: search.traceId };
        });
        const find = (text) =>
          logs.find((log) =>
            log.attributes?.some(
              (attr) =>
                attr.key === "exception.message" &&
                attr.value.stringValue === text,
            ),
          );
        assert.equal(find("bound-checkout-error").traceId, result.checkout);
        assert.equal(find("bound-search-error").traceId, result.search);
        assert(!find("unrelated-error").traceId);
        const spans = requests
          .filter((request) => request.path.endsWith("/traces"))
          .flatMap((request) =>
            JSON.parse(request.body).resourceSpans.flatMap((resource) =>
              resource.scopeSpans.flatMap((scope) => scope.spans),
            ),
          );
        const parent = spans.find(
          (span) =>
            span.name === "checkout" && span.traceId === result.checkout,
        );
        assert(parent);
        assert(
          spans.some(
            (span) =>
              span.traceId === result.checkout &&
              span.parentSpanId === parent.spanId,
          ),
        );
      } finally {
        await interactionPage.close();
      }
    },
  );
  await check(
    "long tasks and route timing stay off until remote config streams them",
    async () => {
      const perfPage = await browser.newPage();
      const attribute = (log, key) => {
        const value = log.attributes?.find((attr) => attr.key === key)?.value;
        return (
          value?.stringValue ?? Number(value?.intValue ?? value?.doubleValue)
        );
      };
      const exercise = (path) =>
        perfPage.evaluate(async (path) => {
          // The browser does not time a script DevTools evaluates, so the block runs in a task of the page.
          await new Promise((resolve) =>
            setTimeout(() => {
              const until = performance.now() + 200;
              while (performance.now() < until);
              resolve();
            }, 0),
          );
          history.pushState(null, "", path);
          await fetch("/data");
          await new Promise((resolve) => setTimeout(resolve, 300));
          document.body.appendChild(document.createElement("section"));
          await new Promise((resolve) => setTimeout(resolve, 1200));
          await Traceway.flush();
        }, path);
      try {
        document = { schemaVersion: 1 };
        await perfPage.goto(origin);
        await perfPage.evaluate(async () => {
          Traceway.init(`perf@${location.origin}`, {
            captureWebVitals: false,
            captureResourceTiming: false,
            sessionRecording: false,
            exportDelayMs: 60000,
          });
          await Traceway.refreshConfig();
        });
        await exercise("/off");
        assert(!names().includes("browser.long_task"));
        assert(!names().includes("browser.route_timing"));

        document = {
          schemaVersion: 1,
          signals: {
            longTasks: { mode: "stream" },
            routeTiming: { mode: "stream" },
          },
        };
        await perfPage.evaluate(() => Traceway.refreshConfig());
        await exercise("/orders");
        const blocks = logs.filter(
          (log) => log.eventName === "browser.long_task",
        );
        assert(
          blocks.some(
            (log) => attribute(log, "browser.long_task.duration") >= 150,
          ),
          "the 200 ms block is reported",
        );
        const routes = logs.filter(
          (log) => log.eventName === "browser.route_timing",
        );
        assert.equal(routes.length, 1);
        assert.equal(attribute(routes[0], "url.full"), `${origin}/orders`);
        assert.equal(
          attribute(routes[0], "browser.route_timing.outcome"),
          "settled",
        );
        assert.equal(attribute(routes[0], "browser.route_timing.requests"), 1);
        const duration = attribute(routes[0], "browser.route_timing.duration");
        assert(duration >= 300 && duration < 1000, `route took ${duration} ms`);
      } finally {
        await perfPage.close();
      }
    },
  );
  await check(
    "metrics travel as one aggregated payload per flush and a failed one is retried once",
    async () => {
      const metricsPage = await browser.newPage();
      const metricsOf = (payload) =>
        Object.fromEntries(
          payload.resourceMetrics[0].scopeMetrics[0].metrics.map((m) => [
            m.name,
            m,
          ]),
        );
      const resourceOf = (payload) =>
        Object.fromEntries(
          payload.resourceMetrics[0].resource.attributes.map((a) => [
            a.key,
            Object.values(a.value)[0],
          ]),
        );
      const retriesOf = (id) =>
        metricPayloads
          .map(resourceOf)
          .filter((r) => r["traceway.retry"] && r["traceway.batch_id"] === id);
      const load = async () => {
        await metricsPage.goto(`${origin}/orders/8841`);
        await metricsPage.evaluate(() => {
          Traceway.init(`metrics@${location.origin}`, {
            sessionRecording: false,
            version: "4.2.0",
          });
        });
        await new Promise((resolve) => setTimeout(resolve, 700));
      };
      const block = () =>
        metricsPage.evaluate(
          () =>
            new Promise((resolve) =>
              setTimeout(() => {
                const until = performance.now() + 200;
                while (performance.now() < until);
                setTimeout(resolve, 1300);
              }, 0),
            ),
        );
      try {
        document = { schemaVersion: 1 };
        metricPayloads.length = 0;
        const logsBefore = logs.length;
        await metricsPage.goto(`${origin}/orders/8841`);
        await metricsPage.evaluate(async () => {
          Traceway.init(`metrics@${location.origin}`, {
            sessionRecording: false,
            version: "4.2.0",
          });
          await Traceway.refreshConfig();
        });
        await block();

        metricsStatus = 503;
        await metricsPage.evaluate(() => Traceway.flush());
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assert.equal(
          metricPayloads.length,
          1,
          "a rejected upload is not retried while the page lives",
        );
        const failedId = resourceOf(metricPayloads[0])["traceway.batch_id"];
        assert.match(failedId, /^[0-9a-f]{32}$/);
        const first = metricsOf(metricPayloads[0]);
        const blocks =
          first["browser.long_task.duration"].exponentialHistogram.dataPoints;
        assert.equal(blocks[0].scale, 3);
        assert(
          blocks[0].attributes.some(
            (a) => a.key === "url.path" && a.value.stringValue === "/orders/:id",
          ),
          "the path is normalized on the device",
        );

        metricsStatus = 200;
        await block();
        await metricsPage.goto("about:blank");
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The browser fires `pagehide` and then `visibilitychange`; the web vitals library reports from both.
        assert(
          metricPayloads.length >= 2 && metricPayloads.length <= 3,
          `${metricPayloads.length} payloads when the page goes away`,
        );
        const last = Object.assign(
          {},
          ...metricPayloads.slice(1).map(metricsOf),
        );
        assert.equal(last["browser.page_view"].sum.dataPoints[0].asDouble, 1);
        assert(last["browser.long_task.blocking_time"], "blocking time per page view");
        assert(
          last["browser.web_vital.lcp"] || last["browser.web_vital.cls"],
          "the final web vitals are uploaded while the page goes away",
        );
        const resource = resourceOf(metricPayloads.at(-1));
        assert.equal(resource["traceway.metrics"], "aggregated");
        assert.equal(resource["service.version"], "4.2.0");
        assert.equal(retriesOf(failedId).length, 0);

        await load();
        assert.equal(
          retriesOf(failedId).length,
          1,
          "the failed payload is sent again on the next page load, as the same batch",
        );
        await load();
        assert.equal(retriesOf(failedId).length, 1, "and only once");
        assert(
          !logs
            .slice(logsBefore)
            .some((log) => log.eventName === "browser.web_vital"),
          "the web vital events stay on the device",
        );
      } finally {
        metricsStatus = 200;
        await metricsPage.close();
      }
    },
  );
  await check(
    "views are named by the route templates of a Vue Router the app never handed over",
    async () => {
      const routerPage = await browser.newPage();
      try {
        document = { schemaVersion: 1 };
        metricPayloads.length = 0;
        // Slugs the path normalization leaves alone, so `:slug` can only have come from the router.
        await routerPage.goto(`${origin}/products/blue-shoes`);
        await routerPage.evaluate(async () => {
          Traceway.init(`routes@${location.origin}`, {
            sessionRecording: false,
          });
          await Traceway.refreshConfig();
        });
        for (const src of ["/vue.js", "/vue-router.js"])
          await routerPage.addScriptTag({ url: src });
        await routerPage.evaluate(async () => {
          const view = { render: () => Vue.h("p", "page") };
          const router = VueRouter.createRouter({
            history: VueRouter.createWebHistory(),
            routes: [
              { path: "/products/:slug", component: view },
              { path: "/cart", component: view },
            ],
          });
          const mount = window.document.createElement("div");
          window.document.body.appendChild(mount);
          Vue.createApp({ render: () => Vue.h(VueRouter.RouterView) })
            .use(router)
            .mount(mount);
          await router.isReady();
          await router.push("/products/red-boots");
          await router.push("/cart");
          await Traceway.flush();
        });
        await expect.poll(() => metricPayloads.length).toBeGreaterThan(0);
        const views = {};
        for (const payload of metricPayloads)
          for (const metric of payload.resourceMetrics[0].scopeMetrics[0].metrics)
            if (metric.name === "browser.page_view")
              for (const point of metric.sum.dataPoints) {
                const path = point.attributes.find((a) => a.key === "url.path");
                views[path.value.stringValue] =
                  (views[path.value.stringValue] ?? 0) + Number(point.asDouble ?? point.asInt);
              }
        assert.deepEqual(views, { "/products/:slug": 2 });
      } finally {
        await routerPage.close();
      }
    },
  );
  await check(
    "streamed resource timing leaves out the SDK's own requests, so exports do not feed themselves",
    async () => {
      const previous = document;
      document = {
        schemaVersion: 1,
        signals: { resourceTiming: { mode: "stream" } },
      };
      const timingContext = await browser.newContext();
      const timingPage = await timingContext.newPage();
      timingPage.on("pageerror", (error) => errors.push(error.message));
      const resourceUrls = (from) =>
        requests
          .slice(from)
          .filter((r) => r.path === "/api/otel/v1/logs")
          .flatMap((r) =>
            JSON.parse(r.body).resourceLogs.flatMap((resource) =>
              resource.scopeLogs.flatMap((scope) => scope.logRecords),
            ),
          )
          .filter((record) => record.eventName === "browser.resource_timing")
          .map(
            (record) =>
              record.attributes.find((a) => a.key === "url.full")?.value
                .stringValue,
          );
      try {
        await timingPage.goto(origin);
        const start = requests.length;
        await timingPage.evaluate(async () => {
          Traceway.init(`browser@${location.origin}`, {
            captureWebVitals: false,
            exportDelayMs: 100,
          });
          await Traceway.refreshConfig();
          await fetch("/resource-timing-application-request");
        });
        await expect
          .poll(() =>
            resourceUrls(start).some((url) =>
              url.endsWith("/resource-timing-application-request"),
            ),
          )
          .toBe(true);
        // Before the fix every export was measured and sent again a moment later, for as long as the page lived.
        await timingPage.waitForTimeout(1500);
        const idle = requests.length;
        await timingPage.waitForTimeout(1500);
        assert.deepEqual(resourceUrls(idle), []);
        assert.deepEqual(
          resourceUrls(start).filter((url) =>
            new URL(url).pathname.startsWith("/api/"),
          ),
          [],
        );
      } finally {
        document = previous;
        await timingContext.close();
      }
    },
  );
  await check("standalone local policy exports to independent OTLP endpoints without OpAMP or replay", async () => {
    const standaloneContext = await browser.newContext();
    const standalonePage = await standaloneContext.newPage();
    try {
      await standalonePage.goto(origin);
      const start = requests.length;
      await standalonePage.evaluate(() => {
        Traceway.init({
          serviceName: "standalone-test",
          telemetry: {
            url: location.origin + "/standalone",
            metrics: { url: location.origin + "/separate/v1/metrics", headers: { Authorization: "Bearer metrics-only" } },
          },
          remoteConfig: true,
          sessionRecording: true,
          captureWebVitals: false,
          captureResourceTiming: false,
          exportDelayMs: 60_000,
          collection: {
            signals: { console: { mode: "stream" }, network: { mode: "stream" } },
            metrics: { flushSeconds: 30 },
          },
        });
        Traceway.track("local-buffered-context");
        console.warn("standalone-console");
        Traceway.captureException(new Error("standalone-error"));
        Traceway.count("checkout.complete");
      });
      await standalonePage.evaluate(async () => {
        await fetch("/standalone-application-request");
        await Traceway.flush();
        await Traceway.shutdown();
      });
      const sent = requests.slice(start);
      assert(sent.some(r => r.path === "/standalone/v1/logs" && r.body.includes("standalone-error")));
      assert(sent.some(r => r.path === "/standalone/v1/logs" && r.body.includes("local-buffered-context")));
      assert(sent.some(r => r.path === "/standalone/v1/traces"));
      assert(sent.some(r => r.path === "/separate/v1/metrics"));
      assert(sent.every(r => !r.path.startsWith("/api/")), "standalone must never contact Traceway APIs");
      for (const request of sent) {
        assert.equal(request.auth, request.path === "/separate/v1/metrics" ? "Bearer metrics-only" : undefined);
        // Another provider may not allow the header across origins: only Traceway's endpoints get gzip.
        assert.equal(request.encoding, undefined, `${request.path} was sent with Content-Encoding`);
      }
    } finally {
      await standaloneContext.close();
    }
  });
  await check("logs, spans and metrics leave for Traceway gzipped", async () => {
    const gzipContext = await browser.newContext();
    const tab = await gzipContext.newPage();
    try {
      await tab.goto(origin);
      const start = requests.length;
      await tab.evaluate(async () => {
        Traceway.init({
          token: "browser",
          baseUrl: location.origin,
          remoteConfig: false,
          sessionRecording: false,
          captureWebVitals: false,
          captureResourceTiming: false,
          collection: { signals: { network: { mode: "stream" } } },
        });
        for (let i = 0; i < 100; i++) console.log("cart updated", { items: i });
        for (let i = 0; i < 20; i++) await fetch(`/gzip-check-request/${i}`);
        Traceway.count("checkout.complete");
        Traceway.captureException(new Error("gzip-check"));
        await Traceway.flush();
      });
      const sent = requests.slice(start).filter((r) => /^\/api\/otel\/v1\/(logs|traces|metrics)$/.test(r.path));
      for (const kind of ["logs", "traces", "metrics"])
        assert(sent.some((r) => r.path.endsWith(kind) && r.encoding === "gzip"), `no gzipped ${kind} upload`);
      for (const request of sent)
        if (request.body.length >= 1024)
          assert.equal(request.encoding, "gzip", `${request.path} of ${request.body.length} bytes left uncompressed`);
      // The exception with its hundred console lines: a few KB instead of tens.
      const flushed = sent.find((r) => r.path.endsWith("/logs") && r.body.includes("gzip-check"));
      assert(flushed.body.length > 20_000 && flushed.wireBytes < flushed.body.length / 5, `${flushed.wireBytes} of ${flushed.body.length}`);
    } finally {
      await gzipContext.close();
    }
  });
  await check("console lines between style changes force no layout on a phone", async () => {
    // On a phone, and in a frame, reading window.innerWidth makes the browser lay the page out first.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const tab = await phone.newPage();
    try {
      await tab.goto(`${origin}/phone`);
      await tab.evaluate(() =>
        Traceway.init({ token: "browser", baseUrl: location.origin, remoteConfig: false, sessionRecording: false, captureWebVitals: false }),
      );
      const cdp = await phone.newCDPSession(tab);
      await cdp.send("Performance.enable");
      const layouts = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount").value;
      const before = await layouts();
      await tab.evaluate(() => {
        const grid = document.getElementById("grid");
        for (let i = 0; i < 300; i++) {
          grid.style.paddingLeft = `${i % 7}px`;
          console.log("step", i);
        }
      });
      const forced = (await layouts()) - before;
      assert(forced <= 10, `${forced} layouts for 300 console lines`);
    } finally {
      await phone.close();
    }
  });
  await check("init() after the page has loaded records the landing navigation and the page load", async () => {
    const lateContext = await browser.newContext();
    const tab = await lateContext.newPage();
    try {
      await tab.goto(origin);
      await tab.waitForLoadState("load");
      await tab.waitForTimeout(300);
      const start = logs.length;
      await tab.evaluate(() =>
        Traceway.init({
          token: "browser",
          baseUrl: location.origin,
          remoteConfig: false,
          sessionRecording: false,
          captureWebVitals: false,
          collection: { signals: { navigation: { mode: "stream" }, resourceTiming: { mode: "stream" } } },
        }),
      );
      await expect
        .poll(async () => {
          await tab.evaluate(() => Traceway.flush());
          const names = logs.slice(start).map((log) => log.eventName);
          return ["browser.navigation", "browser.navigation_timing"].map((name) => names.filter((n) => n === name).length);
        })
        .toEqual([1, 1]);
    } finally {
      await lateContext.close();
    }
  });
  await check("an older browser's requests and pages work as without the SDK", async () => {
    // Emulated by taking away what such a browser lacks: Object.hasOwn (before Chrome 93, Firefox 92, Safari 15.4)
    // and Array.prototype.findLast (before Chrome 97, Firefox 104, Safari 15.4).
    for (const strip of [
      () => delete Object.hasOwn,
      () => delete Array.prototype.findLast,
    ]) {
      const oldContext = await browser.newContext();
      await oldContext.addInitScript(strip);
      const tab = await oldContext.newPage();
      const pageErrors = [];
      tab.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await tab.goto(`${origin}/hero`);
        const start = logs.length;
        const answers = await tab.evaluate(async () => {
          Traceway.init({ token: "browser", baseUrl: location.origin, remoteConfig: false, sessionRecording: false });
          const status = (sent) => sent.then((response) => response.status, (error) => String(error));
          return [
            await status(fetch("/old-browser/get")),
            await status(fetch("/old-browser/post", { method: "POST", body: "{}" })),
            // The instrumentation copies the request for its span first: after a failure the app's own is spent.
            await status(fetch(new Request("/old-browser/request", { method: "POST", body: "{}" }), { headers: { "x-app": "1" } })),
            await new Promise((resolve) => {
              const xhr = new XMLHttpRequest();
              xhr.open("POST", "/old-browser/xhr");
              xhr.onload = () => resolve(xhr.status);
              xhr.onerror = () => resolve("XHR error");
              xhr.send("{}");
            }),
          ];
        });
        assert.deepEqual(answers, [200, 200, 200, 200]);
        // The largest contentful paint is reported once the user acts and the page is hidden.
        await tab.click("#action");
        await tab.waitForTimeout(500);
        await tab.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await tab.waitForTimeout(500);
        await tab.evaluate(() => Traceway.flush());
        assert.deepEqual(pageErrors, []);
        assert.deepEqual(logs.slice(start).filter((log) => log.eventName === "exception"), []);
      } finally {
        await oldContext.close();
      }
    }
  });
  await check("a Content-Security-Policy without blob: workers costs one violation, and the replay is still uploaded", async () => {
    const cspContext = await browser.newContext();
    const tab = await cspContext.newPage();
    try {
      await tab.goto(`${origin}/csp`);
      const start = recordings.length;
      await tab.evaluate(async () => {
        window.__violations = [];
        document.addEventListener("securitypolicyviolation", (event) => window.__violations.push(event.violatedDirective));
        Traceway.init({ token: "browser", baseUrl: location.origin, remoteConfig: false, recordAllSessions: true, captureWebVitals: false });
        await new Promise((resolve) => setTimeout(resolve, 1000));
        for (let round = 0; round < 3; round++) {
          document.body.append(document.createElement("p"));
          Traceway.captureException(new Error(`csp ${round}`));
          await Traceway.flush();
        }
      });
      await expect.poll(() => recordings.length).toBeGreaterThan(start);
      // The Worker is tried once per page; after that the main thread does the work.
      assert.deepEqual(await tab.evaluate(() => window.__violations), ["worker-src"]);
    } finally {
      await cspContext.close();
    }
  });
  assert.deepEqual(errors, []);
  console.log("Browser regression checks passed.");
} finally {
  await browser.close();
  for (const host of [server, corsPictures.host, plainPictures.host])
    await new Promise((resolve) => host.close(resolve));
}
