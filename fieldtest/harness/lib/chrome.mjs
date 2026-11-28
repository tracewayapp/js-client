// Launching Chromium and creating the context for a device class (03-MEASUREMENT.md §3.1).
import fs from "node:fs";
import path from "node:path";
import { HARNESS_DIR, PLAYWRIGHT } from "./util.mjs";

const { chromium } = await import(PLAYWRIGHT);
export { chromium };

export const CHROME_FLAGS = [
  "--enable-precise-memory-info",
  "--js-flags=--expose-gc",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  // One renderer for the page: no spare renderer that could be mistaken for it.
  "--disable-features=SpareRendererForSitePerProcess",
];

export const DEVICES = {
  // The main class (lead's decision, wave 3): a phone screen, touch, no CPU throttle. CDP's throttle spins the
  // renderer's main thread (≈76 % of a core at idle), so CPU is measured without it.
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, cpuThrottle: 1, touch: true, navH: 60 },
  // A mid-range phone's main thread: 390×844 at device scale 2, touch, CPU throttled 4× through CDP (supplement).
  mobile4x: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, cpuThrottle: 4, touch: true, navH: 60 },
  desktop: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, cpuThrottle: 1, touch: false, navH: 0 },
};
export const TOP_BAR_H = 56;

/** Chromium, new headless mode, every process pinned to the app cores by the wrapper script. */
export async function launchChromium({ pinned = true, extraArgs = [] } = {}) {
  const real = chromium.executablePath();
  const opts = { channel: "chromium", headless: true, args: [...CHROME_FLAGS, ...extraArgs] };
  if (pinned) {
    opts.executablePath = path.join(HARNESS_DIR, "bin/chrome-pinned.sh");
    delete opts.channel;
    process.env.FM_CHROME_BIN = real;
  }
  const browser = await chromium.launch(opts);
  return browser;
}

export function contextOptions(device, { videoDir } = {}) {
  const d = DEVICES[device];
  if (!d) throw new Error(`unknown device class ${device}`);
  const o = {
    viewport: d.viewport,
    screen: d.viewport,
    deviceScaleFactor: d.deviceScaleFactor,
    isMobile: d.isMobile,
    hasTouch: d.hasTouch,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  };
  if (videoDir) o.recordVideo = { dir: videoDir, size: d.viewport };
  return o;
}

/** The renderer that runs the page: the renderer with the most CPU time (logged with the others). */
export async function rendererPid(browserCdp) {
  const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
  const renderers = processInfo.filter((p) => p.type === "renderer").sort((a, b) => b.cpuTime - a.cpuTime);
  const browserProc = processInfo.find((p) => p.type === "browser");
  return { pid: renderers[0]?.id ?? null, browserPid: browserProc?.id ?? null, all: processInfo };
}

/** Pids of the browser process and all its descendants, from /proc. */
export function processTree(rootPid) {
  const children = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch {
      /* gone */
    }
  }
  const out = [];
  const walk = (p) => {
    out.push(p);
    for (const c of children.get(p) ?? []) walk(c);
  };
  walk(rootPid);
  return out;
}
