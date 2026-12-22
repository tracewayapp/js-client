#!/usr/bin/env node
// Startup and page-load measurement (03-MEASUREMENT.md §3.1 M-ST-3 and §4), one round per call.
//
//   tools/bin/benchrun taskset -c 2,3 node fieldtest/harness/loadtest.mjs --campaign <id> --round <n>
//        [--variants off,off2,core,buffer,stream,stream-img] [--device phone] [--gateway URL --ledger-dir DIR]
//        [--seed N] [--platform web@ci] [--results-root DIR]
//
// A round loads the app once in every variant, in an order drawn from plan.json's seed and the round number. Each
// load: a new browser process (cold, empty cache, clean SDK state), CDP network conditions of 9 Mbit/s down and
// 170 ms latency (upload not limited: the spec names none), the device class's CPU throttle; navigate; record
// navigation start -> FM_READY (M-ST-1) and -> FM_FULLY (M-ST-2), the probe's FCP, LCP and total blocking time up to
// FM_FULLY (M-ST-3) and the transfer size of the SDK's chunks (M-NET-3); wait 5 s; close. Each load is a run folder
// <platform>/runs/<run-id>/ with scenario "S0-startup" and block = round, so tools/stats/summarize.mjs pairs them.
// Keep the raw gateway directory private. Results omit authorization, but
// captured traffic, body files and driver input can still include test data.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { contextOptions, DEVICES, launchChromium } from "./lib/chrome.mjs";
import { makeRng } from "../app/src/rng.ts";
import { exportResults, gateway } from "./lib/gateway.mjs";
import { ensureDist, startServer, DEFAULT_PORT } from "./serve.mjs";
import { HARNESS_DIR, hex4, mkdirp, parseArgs, readJson, REPO_DIR, round, SFT_DIR, sleep, writeJson } from "./lib/util.mjs";

const { journeyHash, fixturesHash } = await import("./lib/hashes.mjs");
const args = parseArgs(process.argv.slice(2), { defaults: { variants: "off,off2,core,buffer,stream,stream-img", device: "phone", round: "1" }, flags: ["retry"] });
const GATEWAY = (args.gateway ?? process.env.FM_GATEWAY ?? "http://127.0.0.1:18190").replace(/\/+$/, "");
process.env.FM_GATEWAY = GATEWAY;
const ledgerDir = args["ledger-dir"] ?? process.env.FM_LEDGER_DIR ?? null;
const platform = args.platform ?? (args.device === "phone" ? "web" : `web@${args.device}`);
const campaignDir = path.join(args["results-root"] ?? path.join(SFT_DIR, "results"), args.campaign);
// --seed (a CI run, ci.mjs), else the campaign's plan.json.
const plan = args.seed !== undefined ? { seed: Number(args.seed) >>> 0 } : readJson(path.join(SFT_DIR, "results", args.campaign, "plan.json"), { seed: 1 });
/** The SDK the app was built with: FM_SDK_COMMIT on a CI run, else this checkout's commit. */
function sdkCommit() {
  if (process.env.FM_SDK_COMMIT) return { commit: process.env.FM_SDK_COMMIT, dirty: false };
  try {
    const commit = execFileSync("git", ["-C", REPO_DIR, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["-C", REPO_DIR, "status", "--porcelain", "--", "packages"], { encoding: "utf8" }).trim() !== "";
    return { commit, dirty };
  } catch {
    return { commit: "unknown", dirty: null };
  }
}
const device = DEVICES[args.device];
const NETWORK = { offline: false, latency: 170, downloadThroughput: 9e6 / 8, uploadThroughput: -1 };
const roundNo = Number(args.round);

async function oneLoad(variant, order) {
  const dist = variant.startsWith("off") ? "off" : "sdk";
  let server = null;
  if (!(await ensureDist(dist))) server = await startServer({ dist, port: DEFAULT_PORT });
  const runId = `web-S0-startup-${variant}-b${String(roundNo).padStart(2, "0")}-${hex4()}`;
  const outDir = mkdirp(path.join(campaignDir, platform, "runs", runId));
  await gateway.setRun(runId).catch(() => {});
  await sleep(3000);
  const browser = await launchChromium();
  const context = await browser.newContext(contextOptions(args.device));
  await context.addInitScript({ path: path.join(HARNESS_DIR, "lib/probe.js") });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", NETWORK);
  if (device.cpuThrottle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: device.cpuThrottle });
  const q = new URLSearchParams({ fmRun: runId, fmVariant: variant, fmScenario: "S0", fmTarget: `chromium-headless ${args.device}`, fmCampaign: args.campaign, fmBaseUrl: GATEWAY, fmFixtures: `${GATEWAY}/fx` });
  const navStart = Date.now();
  await page.goto(`http://127.0.0.1:${DEFAULT_PORT}/?${q}`, { waitUntil: "commit", timeout: 60000 });
  let ready = null;
  let fully = null;
  for (const t = Date.now(); Date.now() - t < 60000 && !(ready && fully); ) {
    const fm = await page.evaluate(() => window.__fm ?? []).catch(() => []);
    ready ??= Number(fm.find((m) => m.startsWith("FM_READY "))?.split(" ")[1]) || null;
    fully ??= Number(fm.find((m) => m.startsWith("FM_FULLY "))?.split(" ")[1]) || null;
    await sleep(25);
  }
  await sleep(5000);
  const probe = await page.evaluate(() => {
    const p = window.__fmProbe;
    return { vitals: p.vitals, navigation: p.navigation, longTasks: p.longTasks, timeOrigin: p.timeOrigin, resources: p.resources.filter((r) => /\.js(\?|$)/.test(r[0])) };
  });
  const loadEnd = fully ? fully - probe.timeOrigin : probe.vitals.lcp ?? 0;
  const lt = probe.longTasks.filter((x) => x.start <= loadEnd);
  const sdkBytes = probe.resources.filter((r) => /\/assets\/sdk-/.test(r[0])).reduce((a, r) => a + (r[4] || 0), 0);
  const endEpoch = Date.now();
  await page.close({ runBeforeUnload: true });
  await browser.close();
  if (server) await server.close();
  if (ledgerDir) {
    await gateway.quiet(runId, 3000, 30000).catch(() => {});
    try {
      exportResults(ledgerDir, runId, outDir, false);
    } catch {}
  }
  const sdk = sdkCommit();
  const flags = [];
  if (process.env.BENCHRUN_STATE === "noisy") flags.push("noisy");
  const valid = !!ready && !!fully;
  if (!valid) flags.push("invalid");
  const run = {
    runId,
    campaign: args.campaign,
    platform,
    target: `chromium-headless ${args.device}`,
    scenario: "S0-startup",
    variant,
    block: roundNo,
    orderInBlock: order,
    evidence: false,
    t0EpochMs: navStart,
    endEpochMs: endEpoch,
    valid,
    flags,
    sessionId: null,
    projectId: null,
    device: { width: device.viewport.width, height: device.viewport.height, scale: device.deviceScaleFactor },
    metrics: {
      "M-ST-1": ready ? ready - navStart : null,
      "M-ST-2": fully ? fully - navStart : null,
      "M-ST-3": { fcp: probe.vitals.fcp, lcp: probe.vitals.lcp, tbtMs: round(lt.reduce((a, x) => a + Math.max(0, x.dur - 50), 0), 1), longTasks: lt.length, ttfb: probe.vitals.ttfb },
      "M-NET-3": round(sdkBytes / 1024, 1),
    },
    units: "M-ST in ms from navigation start; M-NET-3 KB transferred for sdk-* chunks",
    build: { sdkCommit: sdk.commit, sdkDirty: sdk.dirty, dist: `dist-${dist}` },
    network: NETWORK,
    journeyHash: journeyHash(),
    fixturesHash: fixturesHash(),
    benchrun: process.env.BENCHRUN_STATE ?? null,
    scripts: probe.resources.map((r) => ({ file: r[0].split("/").pop(), transferSize: r[4], decoded: r[6] })),
  };
  for (const k of ["M-ST-1", "M-ST-2"]) if (run.metrics[k] == null) delete run.metrics[k];
  writeJson(path.join(outDir, "run.json"), run);
  return run;
}

async function main() {
  const variants = args.variants.split(",");
  // The round's order: a shuffle seeded from the plan's seed and the round number.
  const rnd = makeRng((plan.seed ^ Math.imul(roundNo + 1, 0x9e3779b1)) >>> 0);
  const order = [...variants];
  for (let k = order.length - 1; k > 0; k--) {
    const j = Math.floor(rnd() * (k + 1));
    [order[k], order[j]] = [order[j], order[k]];
  }
  for (const [i, variant] of order.entries()) {
    const r = await oneLoad(variant, i);
    console.log(JSON.stringify({ runId: r.runId, variant, valid: r.valid, flags: r.flags, "M-ST-1": r.metrics["M-ST-1"], "M-ST-2": r.metrics["M-ST-2"] }));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
