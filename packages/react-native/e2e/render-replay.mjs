#!/usr/bin/env node
// Renders a stored recording the way the dashboard does (rrweb's Replayer in Chromium) and takes a picture of it
// at the moments of the journey, so a person can put the replay next to the real screen without running anything.
//
//   node render-replay.mjs --recording out/recording.json --out out/review [--real out/screens]
//
// A moment is the first frame in which a marker text of the journey is on screen, plus a settle time. `--real`
// names a folder of screenshots of the device taken at the same moments (`<name>.png`, as the Maestro flow
// saves them); they are copied next to the replay's pictures, and `index.html` shows the pairs side by side.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { play } from "./mirror.mjs";

const require = createRequire(import.meta.url);
const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith("--")) pairs.push([arg.slice(2), all[i + 1]]);
    return pairs;
  }, []),
);
const out = path.resolve(args.out ?? "review");
fs.mkdirSync(out, { recursive: true });

// `without`: texts of the screens that follow and keep this one's text on screen.
const MOMENTS = [
  { name: "01-home", text: "Browse the catalog" },
  { name: "02-catalog", text: "Product 2", without: ["Buy now"] },
  { name: "03-product", text: "Buy now" },
  { name: "04-checkout", text: "Not paid yet", without: ["Confirm payment"] },
  { name: "05-confirm", text: "Confirm payment" },
  { name: "06-failed", text: "Payment failed", without: ["Confirm payment"] },
  { name: "07-diagnostics", text: "Handled exception" },
];
const SETTLE_MS = 600;

const recording = JSON.parse(fs.readFileSync(args.recording, "utf8"));
const events = recording.events ?? recording;
if (!Array.isArray(events) || events.length < 2) {
  console.error("the recording has no events");
  process.exit(2);
}
const { frames } = play(events);
const first = events[0].timestamp;
const realFile = (name) => args.real && path.join(path.resolve(args.real), `${name}.png`);
const moments = MOMENTS.map((moment) => {
  // The first stretch of frames in which this screen is the one on screen.
  const stretch = [];
  let endsAt = Infinity;
  for (const candidate of frames) {
    const has = (wanted) => candidate.texts.some((text) => text.toLowerCase().includes(wanted.toLowerCase()));
    if (has(moment.text) && !(moment.without ?? []).some(has)) stretch.push(candidate);
    else if (stretch.length > 0) {
      endsAt = candidate.timestamp;
      break;
    }
  }
  if (stretch.length === 0) return { ...moment, offsetMs: null };
  // The moment the device's screenshot was written, when the file still says so and the clocks agree. Else the
  // frame that stayed longest: the screen at rest, not a frame of the animation it came or went with.
  const real = realFile(moment.name);
  const taken = real && fs.existsSync(real) ? fs.statSync(real).mtimeMs : null;
  if (taken !== null && taken > stretch[0].timestamp && taken < endsAt)
    return { ...moment, offsetMs: Math.round(taken - first), by: "screenshot time" };
  let rest = stretch[0];
  let longest = -1;
  stretch.forEach((frame, i) => {
    const until = i + 1 < stretch.length ? stretch[i + 1].timestamp : Math.min(endsAt, frame.timestamp + 10_000);
    if (until - frame.timestamp > longest) {
      longest = until - frame.timestamp;
      rest = frame;
    }
  });
  const at = rest.timestamp + Math.max(0, Math.min(SETTLE_MS, longest - 1));
  return { ...moment, offsetMs: Math.round(at - first), by: "at rest" };
});
const meta = events.find((event) => event.type === 4)?.data ?? { width: 360, height: 780 };

// The package exports no package.json: its entry is dist/rrweb.cjs, next to the files the page loads.
const rrwebDir = path.dirname(path.dirname(require.resolve("rrweb")));
const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="file://${path.join(rrwebDir, "dist/style.css")}">
<style>html,body{margin:0;background:#fff}.replayer-wrapper{transform:none!important}.replayer-mouse,.replayer-mouse-tail{display:none!important}</style>
</head><body><div id="root"></div>
<script src="file://${path.join(rrwebDir, "dist/rrweb.umd.min.cjs")}"></script>
<script>
  window.start = (events) => {
    window.replayer = new rrweb.Replayer(events, { root: document.getElementById("root"), skipInactive: false, showWarning: true, mouseTail: false });
    window.warnings = [];
    const warn = console.warn;
    console.warn = (...a) => { window.warnings.push(a.map(String).join(" ")); warn.apply(console, a); };
  };
  // rrweb applies only the events strictly before the position it is paused at.
  window.seek = (ms) => { window.replayer.pause(ms + 1); return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 150))); };
</script></body></html>`;
const pageFile = path.join(out, "player.html");
fs.writeFileSync(pageFile, page);

const { chromium } = require("playwright");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--allow-file-access-from-files"],
});
const context = await browser.newContext({
  viewport: { width: Math.round(meta.width), height: Math.round(meta.height) },
  deviceScaleFactor: 2,
});
const tab = await context.newPage();
await tab.goto(`file://${pageFile}`);
await tab.evaluate((all) => window.start(all), events);

const rendered = [];
for (const moment of moments) {
  if (moment.offsetMs === null) {
    rendered.push({ ...moment, replay: null });
    continue;
  }
  await tab.evaluate((ms) => window.seek(ms), moment.offsetMs);
  const file = `replay-${moment.name}.png`;
  const frame = tab.frameLocator("iframe").locator("body");
  await frame.screenshot({ path: path.join(out, file) }).catch(() => tab.screenshot({ path: path.join(out, file) }));
  rendered.push({ ...moment, replay: file });
}
const warnings = await tab.evaluate(() => window.warnings ?? []);
await browser.close();

for (const moment of rendered) {
  const real = realFile(moment.name);
  if (real && fs.existsSync(real)) {
    fs.copyFileSync(real, path.join(out, `real-${moment.name}.png`));
    moment.real = `real-${moment.name}.png`;
  }
}

const cell = (file, label) =>
  file ? `<figure><img src="${file}" alt="${label}"><figcaption>${label}</figcaption></figure>` : `<figure class="none"><figcaption>${label}: none</figcaption></figure>`;
fs.writeFileSync(
  path.join(out, "index.html"),
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Replay review</title>
<style>
  body{font:14px/1.4 system-ui,sans-serif;margin:16px;background:#f4f5f7;color:#1c2230}
  section{display:flex;gap:16px;align-items:flex-start;margin:0 0 24px;flex-wrap:wrap}
  h2{font-size:15px;margin:16px 0 8px}
  figure{margin:0;background:#fff;border:1px solid #dfe3ea;border-radius:8px;padding:8px}
  figure img{display:block;width:300px;height:auto}
  figcaption{color:#667085;font-size:12px;padding-top:6px}
  .none{min-width:300px}
</style></head><body>
<h1>Real screen next to the replay</h1>
<p>${events.length} events, ${Math.round((events[events.length - 1].timestamp - first) / 1000)} s; ${warnings.length} replayer warning(s).</p>
${rendered
  .map(
    (m) =>
      `<h2>${m.name} — “${m.text}”${m.offsetMs === null ? " (never on screen in the replay)" : ` at ${(m.offsetMs / 1000).toFixed(1)} s`}</h2>
<section>${cell(m.real, "device")}${cell(m.replay, "replay")}</section>`,
  )
  .join("\n")}
</body></html>`,
);
fs.writeFileSync(path.join(out, "render.json"), JSON.stringify({ moments: rendered, warnings }, null, 1));
console.log(
  rendered.map((m) => `${m.replay ? "ok  " : "none"} ${m.name} ${m.offsetMs === null ? "" : `${m.offsetMs} ms`}`).join("\n"),
);
console.log(`${warnings.length} replayer warning(s) → ${path.join(out, "index.html")}`);
