#!/usr/bin/env node
// The attribution run (03-MEASUREMENT.md §3.1): one extra S6 repetition per variant with the CDP profiler at 1 ms
// and a devtools.timeline trace; then self time per chunk and every long task with its top functions, resolved
// through the build's source maps.
//
//   node fieldtest/harness/attribution.mjs --campaign <id> [--scenario S6] [--variants off,core,buffer,stream,stream-img] [--device mobile4x]
//        runs each variant through tools/bin/benchrun (one run each), then analyses the folders
//   node fieldtest/harness/attribution.mjs --analyse <run folder>
//        analyses one profiled run folder: writes attribution.json next to the profile
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SourceMap } from "node:module";
import { FIELDTEST_DIR, HARNESS_DIR, parseArgs, readJson, SFT_DIR, TOOLS_DIR, writeJson } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { defaults: { scenario: "S6", variants: "off,core,buffer,stream,stream-img", device: "mobile4x" }, flags: [] });

/** Chunk name from a script URL: sdk-traceway, sdk-rrweb, sdk-otel, sdk-otel-lazy, vendor, app, index, or the URL. */
export function chunkOf(url) {
  if (!url) return "(native)";
  const m = url.match(/\/assets\/([a-z-]+?)-[A-Za-z0-9_-]{8}\.js/);
  if (m) return m[1];
  if (url.startsWith("chrome-extension:") || url.startsWith("chrome:")) return "(browser)";
  if (url.includes("__playwright") || url.startsWith("pptr:")) return "(driver)";
  return url.length > 80 ? url.slice(0, 80) : url;
}

const maps = new Map();
function sourceMapFor(url) {
  const file = url.match(/\/assets\/[^/?#]+\.js/)?.[0];
  if (!file) return null;
  if (!maps.has(file)) {
    let sm = null;
    for (const dist of ["dist-sdk", "dist-off"]) {
      const p = path.join(FIELDTEST_DIR, "app", dist, file + ".map");
      if (fs.existsSync(p)) {
        sm = new SourceMap(JSON.parse(fs.readFileSync(p, "utf8")));
        break;
      }
    }
    maps.set(file, sm);
  }
  return maps.get(file);
}
/** A package's own source map (the SDK tarballs ship them), for a second step from its dist file to its sources. */
const pkgMaps = new Map();
function packageMap(source) {
  const rel = source.match(/node_modules\/(.+)$/)?.[1];
  if (!rel) return null;
  if (!pkgMaps.has(rel)) {
    const p = path.join(FIELDTEST_DIR, "app/node_modules", rel + ".map");
    pkgMaps.set(rel, fs.existsSync(p) ? { sm: new SourceMap(JSON.parse(fs.readFileSync(p, "utf8"))), dir: path.dirname(rel) } : null);
  }
  return pkgMaps.get(rel);
}
/** "function (source:line)" through the source map(s); the profile's line and column are 0-based. */
function resolve(cf) {
  const sm = sourceMapFor(cf.url);
  const fallback = `${cf.functionName || "(anonymous)"} (${chunkOf(cf.url)}:${cf.lineNumber + 1}:${cf.columnNumber + 1})`;
  if (!sm || cf.lineNumber < 0) return fallback;
  const e = sm.findEntry(cf.lineNumber, cf.columnNumber);
  if (!e || !e.originalSource) return fallback;
  let name = e.name || cf.functionName || "(anonymous)";
  let src = e.originalSource;
  let line = e.originalLine;
  const pm = packageMap(src);
  if (pm) {
    const e2 = pm.sm.findEntry(e.originalLine, e.originalColumn);
    if (e2?.originalSource) {
      src = path.join(pm.dir, e2.originalSource).replace(/(^|\/)\.\.\//g, "$1");
      line = e2.originalLine;
      if (e2.name) name = e2.name;
    }
  }
  src = src.replace(/^.*node_modules\//, "").replace(/^.*\/fieldtest\/app\//, "app/");
  return `${name} (${src}:${line + 1})`;
}

export function analyse(dir) {
  const profile = readJson(path.join(dir, "profile.cpuprofile"));
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  // Self time per node from samples and their time deltas (µs).
  const self = new Map();
  const times = [];
  let t = profile.startTime;
  for (let i = 0; i < profile.samples.length; i++) {
    t += profile.timeDeltas[i] ?? 0;
    times.push(t);
    const dt = profile.timeDeltas[i + 1] ?? 0;
    self.set(profile.samples[i], (self.get(profile.samples[i]) ?? 0) + dt);
  }
  const byChunk = {};
  const byFn = new Map();
  for (const [id, us] of self) {
    const cf = nodes.get(id).callFrame;
    const special = cf.url ? null : cf.functionName.startsWith("(") ? cf.functionName : "(native)";
    const chunk = special ?? chunkOf(cf.url);
    byChunk[chunk] = (byChunk[chunk] ?? 0) + us;
    if (!special) {
      const key = `${chunk}|${cf.url}|${cf.lineNumber}|${cf.columnNumber}|${cf.functionName}`;
      byFn.set(key, (byFn.get(key) ?? 0) + us);
    }
  }
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  const topFunctions = [...byFn.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 60)
    .map(([key, us]) => {
      const [chunk, url, line, col, fn] = key.split("|");
      return { chunk, fn: resolve({ url, lineNumber: Number(line), columnNumber: Number(col), functionName: fn }), ms: Math.round(us / 100) / 10 };
    });

  // Long tasks: RunTask events of 50 ms or more on the renderer main thread, from the trace.
  const longTasks = [];
  const tracePath = path.join(dir, "trace.json");
  if (fs.existsSync(tracePath)) {
    const trace = readJson(tracePath);
    const events = trace.traceEvents ?? trace;
    const mainTid = events.find((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain");
    for (const e of events) {
      if (e.ph !== "X" || e.name !== "RunTask" || !(e.dur >= 50000)) continue;
      if (mainTid && (e.pid !== mainTid.pid || e.tid !== mainTid.tid)) continue;
      longTasks.push({ ts: e.ts, dur: e.dur });
    }
  }
  const watch = ["takeFullSnapshot", "gzipSync", "maskEvent", "sanitize", "inline", "ImageInliner", "serializeNode", "snapshot"];
  for (const lt of longTasks) {
    const leaf = new Map();
    const onStack = new Set();
    for (let i = 0; i < times.length; i++) {
      if (times[i] < lt.ts || times[i] > lt.ts + lt.dur) continue;
      const id = profile.samples[i];
      const cf = nodes.get(id).callFrame;
      if (!cf.url && cf.functionName.startsWith("(")) continue;
      const k = `${cf.url}|${cf.lineNumber}|${cf.columnNumber}|${cf.functionName}`;
      leaf.set(k, (leaf.get(k) ?? 0) + 1);
      // Which watched SDK functions are on the stack (by resolved name).
      for (let n = id; n != null; n = parent.get(n)) {
        const f = nodes.get(n).callFrame;
        if (!f.url) continue;
        const name = resolve(f).split(" ")[0];
        if (watch.some((w) => name.includes(w))) onStack.add(`${name} [${chunkOf(f.url)}]`);
      }
    }
    lt.top = [...leaf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, n]) => {
        const [url, line, col, fn] = k.split("|");
        return { fn: resolve({ url, lineNumber: Number(line), columnNumber: Number(col), functionName: fn }), chunk: chunkOf(url), samples: n };
      });
    lt.sdkOnStack = [...onStack];
    lt.atMs = Math.round((lt.ts - profile.startTime) / 1000);
    lt.durMs = Math.round(lt.dur / 100) / 10;
    delete lt.ts;
    delete lt.dur;
  }
  const out = {
    run: path.basename(dir),
    profileMs: Math.round((profile.endTime - profile.startTime) / 1000),
    samplingIntervalUs: 1000,
    selfTimeMsByChunk: Object.fromEntries(Object.entries(byChunk).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v / 100) / 10])),
    selfTimeShareByChunk: Object.fromEntries(Object.entries(byChunk).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round((v / total) * 1000) / 10])),
    topFunctions,
    longTasks,
  };
  writeJson(path.join(dir, "attribution.json"), out);
  return out;
}

if (args.analyse) {
  const out = analyse(args.analyse);
  console.log(JSON.stringify({ run: out.run, selfTimeMsByChunk: out.selfTimeMsByChunk, longTasks: out.longTasks.length }, null, 2));
} else if (args.campaign) {
  const benchrun = path.join(TOOLS_DIR, "bin/benchrun");
  for (const variant of args.variants.split(",")) {
    const r = spawnSync(benchrun, ["taskset", "-c", "2,3", process.execPath, path.join(HARNESS_DIR, "run.mjs"), "--campaign", args.campaign, "--scenario", args.scenario, "--variant", variant, "--device", args.device, "--block", "0", "--profile"], {
      stdio: ["ignore", "pipe", "inherit"],
      encoding: "utf8",
    });
    const last = (r.stdout ?? "").trim().split("\n").pop();
    let res = null;
    try {
      res = JSON.parse(last);
    } catch {
      console.error(`run failed for ${variant}: ${r.stdout}`);
      continue;
    }
    const a = analyse(res.outDir);
    console.log(variant, JSON.stringify(a.selfTimeMsByChunk), `${a.longTasks.length} long tasks`);
  }
  const dir = path.join(SFT_DIR, "results", args.campaign, "web", "attribution");
  const summary = fs
    .readdirSync(dir)
    .filter((d) => fs.existsSync(path.join(dir, d, "attribution.json")))
    .map((d) => ({ run: d, ...readJson(path.join(dir, d, "attribution.json")) }))
    .map((a) => ({ run: a.run, selfTimeMsByChunk: a.selfTimeMsByChunk, longTasks: a.longTasks.length, longTasksWithSdk: a.longTasks.filter((l) => l.sdkOnStack.length || l.top.some((t) => t.chunk.startsWith("sdk-"))).length }));
  writeJson(path.join(dir, "summary.json"), summary);
} else {
  console.error("usage: attribution.mjs --campaign <id> [...] | --analyse <run folder>");
  process.exit(2);
}
