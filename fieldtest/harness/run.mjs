#!/usr/bin/env node
// One run of Fieldmart in Chromium (03-MEASUREMENT.md §5.3, AGENT-2-js-client.md step 2, tools/README.md).
//
//   node fieldtest/harness/run.mjs --campaign FT-20261128-1 --scenario S6 --variant stream-img --block 3
//        [--device mobile4x|desktop] [--evidence] [--chart svg] [--profile] [--run <id>] [--order <n>]
//        [--gateway http://127.0.0.1:18191] [--ledger-dir <gateway ledger dir>] [--no-gateway]
//        [--sampler shared|internal] [--journey <path>] [--results-root <dir>] [--remote 1]
//
// Run it through tools/bin/benchrun (it takes the machine-wide lock), pinned to the driver cores:
//   tools/bin/benchrun taskset -c 2,3 node fieldtest/harness/run.mjs …
// Writes results/<campaign>/web/runs/<run-id>/ (evidence: web/evidence/<run-id>/, profiled: web/attribution/).
// Keep the raw gateway directory private. Results omit authorization, but
// captured traffic, body files and driver input can still include test data.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { contextOptions, DEVICES, launchChromium, processTree, rendererPid } from "./lib/chrome.mjs";
import { Driver, LATE_MS } from "./lib/driver.mjs";
import { exportResults, gateway, listenerPids } from "./lib/gateway.mjs";
import { computeMetrics } from "./lib/metrics.mjs";
import { cpuMs, Sampler, threadCpuMs, treeCpuMs } from "./lib/sampler.mjs";
import { ensureDist, startServer, DEFAULT_PORT } from "./serve.mjs";
import { hidePage, VISIBILITY_METHOD } from "./lib/visibility.mjs";
import { FIELDTEST_DIR, HARNESS_DIR, hex4, LineLog, mkdirp, parseArgs, readJson, REPO_DIR, SFT_DIR, SHARED_DIR, sleep, TOOLS_DIR, writeJson } from "./lib/util.mjs";
import { fixturesHash, journeyHash } from "./lib/hashes.mjs";
import { flashSync } from "./lib/sync.mjs";
import { encodeScreen } from "./lib/video.mjs";

const args = parseArgs(process.argv.slice(2), {
  defaults: { device: "mobile4x", block: "0", chart: "canvas", sampler: "shared", order: "0" },
  flags: ["evidence", "profile", "no-gateway", "help", "warmup", "retry"],
});
if (args.help || !args.campaign || !args.scenario) {
  console.error("usage: run.mjs --campaign <id> --scenario S6 --variant stream-img --block 3 [--device mobile4x|desktop] [--evidence] [--chart svg] [--profile] [--gateway URL --ledger-dir DIR]");
  process.exit(2);
}

const VARIANTS = ["off", "off2", "core", "buffer", "stream", "stream-img", "stream-noimg"];
// S7 scenarios name their own variant (shared/journey.json); --variant overrides it.
{
  const j0 = readJson(args.journey ?? path.join(SHARED_DIR, "journey.json"));
  args.variant ??= j0.scenarios[args.scenario]?.variant;
}
if (!VARIANTS.includes(args.variant)) throw new Error(`unknown variant ${args.variant}`);
// The shared sampler is part of the tooling; a runner without it samples in this process.
if (args.sampler === "shared" && !fs.existsSync(path.join(TOOLS_DIR, "sampler/proc-sampler.mjs"))) args.sampler = "internal";
if (!DEVICES[args.device]) throw new Error(`unknown device ${args.device}`);
const evidence = !!args.evidence;
const profile = !!args.profile;
const block = Number(args.block);
const runId = args.run ?? `web-${args.scenario}${args.chart === "svg" ? "-svg" : ""}-${args.variant}-${evidence ? "ev" : `b${String(block).padStart(2, "0")}`}-${hex4()}`;
if (!/^[A-Za-z0-9-]+$/.test(runId)) throw new Error(`bad run id ${runId}`);
const campaignDir = path.join(args["results-root"] ?? path.join(SFT_DIR, "results"), args.campaign);
// One platform folder per device class (lead, wave 3): web/ is the phone class, the others web@<class>/.
export const platformOf = (d) => (d === "phone" ? "web" : `web@${d}`);
const platform = args.platform ?? platformOf(args.device);
const outDir = mkdirp(path.join(campaignDir, platform, evidence ? "evidence" : profile ? "attribution" : "runs", runId));
const dlog = new LineLog(path.join(outDir, "driver.log"), { echo: !!process.env.FM_ECHO });
const appLog = new LineLog(path.join(outDir, "app.log"));
const log = (l) => dlog.write(l);

// The gateway: its URL is also the SDK's base URL and the fixtures' host for this run.
const GATEWAY = (args.gateway ?? process.env.FM_GATEWAY ?? "http://127.0.0.1:18190").replace(/\/+$/, "");
process.env.FM_GATEWAY = GATEWAY;
const ledgerDir = args["ledger-dir"] ?? process.env.FM_LEDGER_DIR ?? null;

const journeyPath = args.journey ?? path.join(SHARED_DIR, "journey.json");
const journey = readJson(journeyPath);
const scenarioKey = args.chart === "svg" && journey.scenarios[`${args.scenario}-svg`] ? `${args.scenario}-svg` : args.scenario;
const scenario = journey.scenarios[scenarioKey];
if (!scenario) throw new Error(`scenario ${scenarioKey} not in ${journeyPath}`);
log(`run ${runId} campaign=${args.campaign} scenario=${scenarioKey} variant=${args.variant} device=${args.device} evidence=${evidence} chart=${args.chart} gateway=${GATEWAY} benchrun=${process.env.BENCHRUN_STATE ?? "none"}`);

const dist = args.variant.startsWith("off") ? "off" : "sdk";
// The ending: the scenario's (S7k: close-now) unless --ending standard|close-now says otherwise (E-42's three cases).
const ending = args.ending ?? scenario.ending ?? "standard";
const device = DEVICES[args.device];
const flags = new Set();
// Noise (GATE1.md "Noise threshold on this host"): a run is noisy only if the other processes averaged more than
// 40 % of one core while it ran; benchrun's start state is recorded but does not flag the run.
if (args.warmup) flags.add("warmup");
if (args.retry) flags.add("retry");
let server = null;
let browser = null;
let browserVersion = null;
let samplerProc = null;
let killed = false;
let relaunched = null;

async function main() {
  if (!(await ensureDist(dist))) server = await startServer({ dist, port: DEFAULT_PORT });
  log(`static server ${server ? "in-process" : "external"} dist-${dist}`);

  // `before` steps (S7i): the stream rule is created on the server before launch.
  let tw = null;
  let project = null;
  const createdRules = [];
  if (scenario.before?.length || scenario.after?.length) {
    const { Traceway } = await import(path.join(TOOLS_DIR, "tw/client.mjs"));
    tw = new Traceway();
    project = await tw.project(platform);
  }
  for (const b of scenario.before ?? []) {
    if (b.do === "createRule") {
      const rule = readJson(path.join(SHARED_DIR, b.file));
      const r = await tw.createRule(project.id, rule);
      createdRules.push(r?.id ?? r?.rule?.id ?? r);
      log(`before: createRule ${b.file} -> ${JSON.stringify(r).slice(0, 160)}`);
    }
  }
  if (!args["no-gateway"]) {
    const r = await gateway.setRun(runId);
    log(`gateway /ctl/run -> ${JSON.stringify(r).slice(0, 200)}`);
  }

  // Chromium, every process pinned to cores 0-1; a fresh context.
  browser = await launchChromium();
  browserVersion = browser.version();
  const context = await browser.newContext(contextOptions(args.device));
  const origin = `http://127.0.0.1:${DEFAULT_PORT}`;
  if (scenario.launchSettings?.fmToken != null) {
    // Also covers a fresh page after a kill. Do not send the token as a URL or referrer.
    await context.addInitScript(({ origin, token }) => {
      if (window === window.top && location.origin === origin) window.__fmLaunchToken = token;
    }, { origin, token: String(scenario.launchSettings.fmToken) });
  }
  await context.addInitScript({ path: path.join(HARNESS_DIR, "lib/probe.js") });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const browserCdp = await browser.newBrowserCDPSession();

  page.on("console", (m) => appLog.write(`console.${m.type()} ${m.text()}`));
  page.on("pageerror", (e) => appLog.write(`pageerror ${String(e.stack ?? e).split("\n").slice(0, 3).join(" | ")}`));
  page.on("crash", () => {
    if (killed) return log("page crash after the journey's kill (expected)");
    flags.add("crashed");
    log("PAGE CRASHED");
  });

  // Evidence: the real screen through Playwright's video recorder (page.screencast with a path), with the
  // compositor's wall time of every frame, and the shared sync flash before the app opens.
  const video = { frames: [], file: path.join(outDir, "screen.webm"), syncEpochMs: null };
  if (evidence) {
    await page.screencast.start({ path: video.file, size: device.viewport, onFrame: ({ timestamp }) => void video.frames.push(Math.round(timestamp)) });
    video.syncEpochMs = (await flashSync(page)).syncEpochMs;
    log(`screencast started; sync flash at ${video.syncEpochMs}`);
  }

  if (device.cpuThrottle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: device.cpuThrottle });
  await cdp.send("Performance.enable", { timeDomain: "timeTicks" });

  const q = new URLSearchParams({
    fmRun: runId,
    fmVariant: args.variant,
    fmScenario: args.scenario,
    fmEvidence: evidence ? "1" : "0",
    fmTarget: `chromium-headless ${args.device}`,
    fmCampaign: args.campaign,
    fmBaseUrl: GATEWAY,
    fmFixtures: `${GATEWAY}/fx`,
  });
  if (args.chart === "svg") q.set("fmChart", "svg");
  for (const [k, v] of Object.entries(scenario.launchSettings ?? {})) {
    if (k !== "fmToken") q.set(k, String(v));
  }
  if (args.remote === "1") q.set("fmRemote", "1");
  const url = `${origin}/?${q}`;
  const navStart = Date.now();
  await page.goto(url, { waitUntil: "commit", timeout: 30000 });
  let markers = [];
  let t0 = null;
  for (const start = Date.now(); Date.now() - start < 30000; ) {
    markers = await page.evaluate(() => window.__fm ?? []).catch(() => []);
    const ready = markers.find((m) => m.startsWith("FM_READY "));
    if (ready) {
      t0 = Number(ready.split(" ")[1]);
      break;
    }
    await sleep(25);
  }
  if (!t0) throw new Error("no FM_READY within 30 s");
  const { pid, browserPid, all } = await rendererPid(browserCdp);
  log(`T0 ${t0} (${t0 - navStart} ms after navigation start); renderer ${pid}; browser ${browserPid}; processes ${JSON.stringify(all)}`);
  const cpuT0 = cpuMs(pid);
  const threadsT0 = threadCpuMs(pid);
  const treeT0 = treeCpuMs(browserPid);
  const perfT0 = (await cdp.send("Performance.getMetrics")).metrics;
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const ownPids = [process.pid, ...listenerPids([18182, 18190, 18191, 18210, 15183])];
  const samplesFile = path.join(outDir, "samples.jsonl");
  let internal = null;
  if (args.sampler === "shared") {
    samplerProc = spawn(process.execPath, [path.join(TOOLS_DIR, "sampler/proc-sampler.mjs"), "--pid", String(pid), "--out", samplesFile, "--threads", "--t0", String(t0), "--group-pids", processTree(browserPid).join(","), "--exclude-pids", ownPids.join(",")], { stdio: "ignore" });
  } else {
    internal = new Sampler({ rendererPid: pid, browserPid, t0, ownPids: () => ownPids });
    internal.start();
  }
  if (profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
    await browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "v8.execute"], screenshots: false });
    await cdp.send("Profiler.start");
    log("profiler (1 ms) and tracing (devtools.timeline) started at T0");
  }

  const driver = new Driver({
    page,
    cdp,
    device: args.device,
    t0,
    evidence,
    outDir,
    log,
    rules: journey.rules,
    scenarioId: args.scenario,
    hooks: {
      fault: (mode, seconds) => (args["no-gateway"] ? Promise.resolve("no gateway") : gateway.fault(mode, seconds)),
      // S7e kill: the renderer is killed (SIGKILL), so the page gets no pagehide, visibilitychange or unload.
      kill: async () => {
        killed = true;
        const { pid: rp } = await rendererPid(browserCdp);
        process.kill(rp, "SIGKILL");
        log(`kill: renderer ${rp} killed`);
        await sleep(300);
      },
      // relaunch: the app opens again in a new page of the same context (localStorage and IndexedDB kept; a new
      // tab's sessionStorage is empty).
      relaunch: async () => {
        const p2 = await context.newPage();
        const c2 = await context.newCDPSession(p2);
        p2.on("console", (m) => appLog.write(`console.${m.type()} ${m.text()}`));
        p2.on("pageerror", (e) => appLog.write(`pageerror ${String(e.stack ?? e).split("\n").slice(0, 3).join(" | ")}`));
        if (device.cpuThrottle > 1) await c2.send("Emulation.setCPUThrottlingRate", { rate: device.cpuThrottle });
        await c2.send("Performance.enable", { timeDomain: "timeTicks" });
        await p2.goto(url, { waitUntil: "commit", timeout: 30000 });
        for (const st = Date.now(); Date.now() - st < 30000; ) {
          const fm = await p2.evaluate(() => window.__fm ?? []).catch(() => []);
          const ready = fm.find((m) => m.startsWith("FM_READY "));
          if (ready) {
            log(`relaunch: FM_READY at +${Number(ready.split(" ")[1]) - t0}`);
            break;
          }
          await sleep(25);
        }
        driver.setPage(p2, c2);
        relaunched = { page: p2, cdp: c2 };
      },
    },
  });
  // --until-ms plays only the start of the scenario (trial runs; never for measured or evidence results).
  await driver.run(scenario, args["until-ms"] ? { untilMs: Number(args["until-ms"]) } : {});
  const endEpoch = Date.now();
  if (profile) {
    const { profile: cpuprofile } = await cdp.send("Profiler.stop");
    fs.writeFileSync(path.join(outDir, "profile.cpuprofile"), JSON.stringify(cpuprofile));
    const trace = await browser.stopTracing();
    fs.writeFileSync(path.join(outDir, "trace.json"), trace);
  }

  // Before the ending, so its work is not counted: CPU, metrics, probe, heap, storage. After a relaunch (S7e) the
  // journey ends in the new page; its cost numbers are not used (S7 is not measured).
  const P = relaunched?.page ?? page;
  const C = relaunched?.cdp ?? cdp;
  const cpuEnd = cpuMs(pid);
  const threadsEnd = threadCpuMs(pid);
  const treeEnd = treeCpuMs(browserPid);
  const perfEnd = (await C.send("Performance.getMetrics")).metrics;
  if (samplerProc) samplerProc.kill("SIGTERM");
  if (internal) internal.stop();
  const probe = await P.evaluate(() => window.__fmProbe);
  markers = await P.evaluate(() => window.__fm ?? []);
  await C.send("HeapProfiler.collectGarbage").catch(() => {});
  const heap = await C.send("Runtime.getHeapUsage").catch(() => null);
  const storage = await P
    .evaluate(async () => {
      const size = (s) => {
        let n = 0;
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          n += k.length + (s.getItem(k) ?? "").length;
        }
        return { keys: s.length, chars: n };
      };
      const est = await navigator.storage?.estimate?.().catch(() => null);
      const dbs = (await indexedDB.databases?.().catch(() => [])) ?? [];
      return { localStorage: size(localStorage), sessionStorage: size(sessionStorage), estimate: est ? { usage: est.usage, details: est.usageDetails } : null, indexedDB: dbs };
    })
    .catch((e) => ({ error: String(e) }));
  const pidAtEnd = (await rendererPid(browserCdp)).pid;
  const rendererChanged = pidAtEnd !== pid && !relaunched;
  if (rendererChanged) log(`RENDERER CHANGED ${pid} -> ${pidAtEnd}`);

  // Standard ending: hidden, 3 s, close with unload handlers. close-now (S7k): closed at once, mid-segment.
  let hidden = { at: null };
  if (ending === "standard") {
    hidden = await hidePage(P);
    log(`ending: page hidden at +${hidden.at - t0} (${VISIBILITY_METHOD})`);
    await sleep(3000);
  }
  if (evidence && !relaunched) {
    await page.screencast.stop();
    log(`screencast stopped: ${video.frames.length} frames`);
  }
  const closeAt = Date.now();
  await P.close({ runBeforeUnload: true });
  log(`ending (${ending}): page closed at +${closeAt - t0}`);

  if (!args["no-gateway"]) {
    const qr = await gateway.quiet(runId, 5000, 90000).catch((e) => ({ error: e.message }));
    log(`ledger quiet: ${JSON.stringify(qr)}`);
  }
  await context.close();
  await browser.close();
  browser = null;
  for (const a2 of scenario.after ?? [])
    if (a2.do === "deleteRule")
      for (const id of createdRules.splice(0)) {
        const r = await tw.deleteRule(project.id, id).catch((e) => ({ error: e.message }));
        log(`after: deleteRule ${id} -> ${JSON.stringify(r).slice(0, 120)}`);
      }
  if (!args["no-gateway"] && ledgerDir) {
    try {
      exportResults(ledgerDir, runId, outDir, evidence);
    } catch (e) {
      log(`ledger export failed: ${String(e.stderr ?? e.message).slice(0, 300)}`);
    }
  }
  const ledger = fs.existsSync(path.join(outDir, "ledger.jsonl"))
    ? fs.readFileSync(path.join(outDir, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : null;

  driver.writeFiles();
  for (const m of markers) appLog.write(`marker ${m}`);
  let samples = [];
  try {
    samples = fs.readFileSync(samplesFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((s) => !s.final);
  } catch {
    samples = internal?.samples ?? [];
    fs.writeFileSync(samplesFile, samples.map((s) => JSON.stringify(s)).join("\n") + "\n");
  }
  const session = markers.find((m) => m.startsWith("FM_SESSION "))?.split(" ")[1] ?? null;
  const durationMs = endEpoch - t0;
  const metrics = computeMetrics({ samples, threadsT0, threadsEnd, cpuT0, cpuEnd, treeT0, treeEnd, durationMs, perfT0, perfEnd, heap, probe, t0Perf: t0 - timeOrigin, endPerf: endEpoch - timeOrigin, ledger });
  // M-CPU-5: idle CPU of S0, from 10 s to the end of the scenario (03-MEASUREMENT.md §2.1).
  if (args.scenario === "S0") {
    const s10 = samples.find((x) => x.t >= 10000 && x.cpuUserMs != null);
    const last = [...samples].reverse().find((x) => x.cpuUserMs != null);
    if (s10 && last && last.t > s10.t) metrics["M-CPU-5"] = Math.round(((last.cpuUserMs + last.cpuSysMs - s10.cpuUserMs - s10.cpuSysMs) / (last.t - s10.t)) * 10000) / 100;
  }
  writeJson(path.join(outDir, "probe.json"), {
    ...probe,
    markers: markers.map((m) => {
      const [name, ...rest] = m.split(" ");
      const n = Number(rest[rest.length - 1]);
      return { name, value: rest.join(" "), epochMs: Number.isFinite(n) && n > 1e12 ? n : null };
    }),
  });

  if (driver.lateSteps.length) flags.add("late");
  const otherPct = metrics.hostOtherPctMean ?? null;
  if ((otherPct ?? 0) > 40) flags.add("noisy");
  const stepFailed = driver.failedSteps.length > 0;
  if (stepFailed || rendererChanged) flags.add("invalid");

  let screen = null;
  if (evidence && fs.existsSync(video.file)) {
    screen = {
      file: encodeScreen(video.file, log),
      // Video time 0 is the first frame the recorder received; Playwright stamps each frame with the compositor's
      // frame-swap wall time, the clock of Date.now() in the page and of the SDK's event timestamps.
      startEpochMs: video.frames[0] ?? null,
      syncEpochMs: video.syncEpochMs,
      source: "Playwright 1.62.1 video recorder (page.screencast.start with a path: the recorder recordVideo uses), VP8 25 fps at the viewport size, re-encoded to H.264 CRF 23",
      width: device.viewport.width,
      height: device.viewport.height,
      scale: 1,
      notes: `${video.frames.length} screencast frames; last at ${video.frames[video.frames.length - 1] ?? "?"}; original in screen.webm`,
    };
    writeJson(path.join(outDir, "screen.json"), screen);
    writeJson(path.join(outDir, "screen-frames.json"), video.frames);
  }

  // A CI run builds the SDK from another checkout of the repo (fieldtest.yml, input sdk_ref), which names it.
  const sdk = process.env.FM_SDK_COMMIT ? { commit: process.env.FM_SDK_COMMIT, dirty: false } : gitInfo(REPO_DIR, "packages");
  const run = {
    runId,
    campaign: args.campaign,
    platform,
    target: `chromium-headless ${args.device}`,
    scenario: args.scenario,
    variant: args.variant,
    block,
    orderInBlock: Number(args.order),
    evidence,
    t0EpochMs: t0,
    endEpochMs: endEpoch,
    valid: !flags.has("late") && !flags.has("crashed") && !flags.has("invalid"),
    flags: [...flags],
    sessionId: session,
    projectId: null,
    device: { width: device.viewport.width, height: device.viewport.height, scale: device.deviceScaleFactor },
    metrics,
    units: "see 03-MEASUREMENT.md §2",
    build: { sdkCommit: sdk.commit, sdkDirty: sdk.dirty, dist: `dist-${dist}`, appBuildId: appBuildId(dist) },
    journeyHash: journeyHash(journeyPath),
    fixturesHash: fixturesHash(),
    scenarioKey,
    chart: args.chart,
    profile,
    navStartEpochMs: navStart,
    hiddenEpochMs: hidden.at,
    closeEpochMs: closeAt,
    rendererPid: pid,
    rendererChanged,
    driver: { maxLateMs: driver.maxLateMs, lateSteps: driver.lateSteps, failedSteps: driver.failedSteps, lateLimitMs: driver.lateMs ?? LATE_MS },
    ending: { kind: ending, method: ending === "standard" ? VISIBILITY_METHOD : "page.close at once (no hidden step)", hiddenToCloseMs: hidden.at ? closeAt - hidden.at : null },
    killed,
    relaunched: !!relaunched,
    gateway: { url: GATEWAY, ledgerDir },
    benchrun: process.env.BENCHRUN_STATE ?? null,
    noise: { otherPct, over25: otherPct != null && otherPct > 25 },
    storage,
    screen,
    chromium: browserVersion,
  };
  writeJson(path.join(outDir, "run.json"), run);
  log(`done: valid=${run.valid} flags=${run.flags.join(",") || "none"} maxLate=${driver.maxLateMs} session=${session}`);
  console.log(JSON.stringify({ runId, outDir, valid: run.valid, flags: run.flags, sessionId: session, maxLateMs: driver.maxLateMs }));
}

function gitInfo(dir, sub) {
  try {
    const commit = execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain", "--", sub], { encoding: "utf8" }).trim() !== "";
    return { commit, dirty };
  } catch {
    return { commit: "unknown", dirty: null };
  }
}
function appBuildId(d) {
  try {
    const html = fs.readFileSync(path.join(FIELDTEST_DIR, "app", `dist-${d}`, "index.html"), "utf8");
    return html.match(/assets\/index-[^"]+\.js/)?.[0] ?? null;
  } catch {
    return null;
  }
}

main()
  .catch(async (e) => {
    log(`ERROR ${e.stack ?? e}`);
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (samplerProc && samplerProc.exitCode === null) samplerProc.kill("SIGTERM");
      if (browser) await browser.close();
    } catch {}
    if (server) await server.close();
    dlog.close();
    appLog.close();
  });
