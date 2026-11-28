#!/usr/bin/env node
// Wave 3 for the web platform, trimmed by the user on 2026-11-28 (deviation from 03-MEASUREMENT.md §5.1, recorded in
// the web summary): the phone class only (390×844, scale 2, touch, no CPU throttle) -> web/; S1 and S6; variants
// off, off2 and stream-img; 3 blocks each in seeded order (plan.json seed); warm-up one off and one stream-img run
// per scenario (flag warmup). Then tools/stats/summarize.mjs on web/, and one evidence run (phone S6 stream-img)
// with the shared checker, the renderer and the scroll-lag experiment (scrollcheck.mjs).
// Every run is its own tools/bin/benchrun call, so the machine lock is released between runs. A measured run that
// comes back invalid or noisy is repeated once at once (flag retry). If benchrun reports noisy for more than
// 30 minutes in a row, the plan stops.
//
//   node fieldtest/harness/plan.mjs --campaign FT-20261128-1 [--dry-run] [--only phone,evidence]
//   environment: FM_GATEWAY (http://127.0.0.1:18191), FM_LEDGER_DIR (the gateway's ledger)
// Progress: web/plan-state.json (resumable) and web/plan.log.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { orderFor } from "./lib/order.mjs";
import { HARNESS_DIR, mkdirp, parseArgs, readJson, SFT_DIR, TOOLS_DIR, writeJson } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { defaults: {}, flags: ["dry-run"] });
if (!args.campaign) {
  console.error("usage: plan.mjs --campaign <id> [--dry-run] [--only phone,evidence]");
  process.exit(2);
}
const campaignDir = path.join(SFT_DIR, "results", args.campaign ?? "");
const webDir = mkdirp(path.join(campaignDir, "web"));
const statePath = path.join(webDir, "plan-state.json");
const logPath = path.join(webDir, "plan.log");
const BENCHRUN = path.join(TOOLS_DIR, "bin/benchrun");
const VARIANTS = ["off", "off2", "stream-img"];
const BLOCKS = 3;
const NOISY_LIMIT_MS = 30 * 60 * 1000;
const DURATION = { S0: 70, S1: 75, S2: 60, S3: 90, S4: 60, S5: 90, S6: 300, S8: 1200 };

/** Every run of the wave, in the order they run. */
export function itemsOf(seed) {
  const items = [];
  for (const scenario of ["S1", "S6"]) {
    items.push({ group: "phone", device: "phone", scenario, variant: "off", block: 0, order: 0, warmup: true });
    items.push({ group: "phone", device: "phone", scenario, variant: "stream-img", block: 0, order: 1, warmup: true });
    for (let b = 1; b <= BLOCKS; b++) orderFor(seed, scenario, "phone", b, VARIANTS).forEach((v, i) => items.push({ group: "phone", device: "phone", scenario, variant: v, block: b, order: i }));
  }
  items.push({ group: "summary", key: "summary|web" });
  items.push({ group: "evidence", device: "phone", scenario: "S6", variant: "stream-img", block: 0, order: 0, evidence: true });
  return items.map((it) => ({ ...it, key: it.key ?? `${it.device}|${it.scenario}|b${it.block}|${it.variant}${it.warmup ? "|warmup" : ""}${it.evidence ? "|evidence" : ""}` }));
}

const log = (line) => {
  const l = `${new Date().toISOString()} ${line}`;
  fs.appendFileSync(logPath, l + "\n");
  console.log(l);
};

function runOne(it, extra = []) {
  const env = { ...process.env };
  let argv;
  void env;
  argv = [path.join(HARNESS_DIR, "run.mjs"), "--campaign", args.campaign, "--scenario", it.scenario, "--variant", it.variant, "--device", it.device, "--block", String(it.block), "--order", String(it.order)];
  if (it.warmup) argv.push("--warmup");
  if (it.evidence) argv.push("--evidence");
  argv.push(...extra);
  const timeoutMs = ((DURATION[it.scenario] ?? 120) + 900) * 1000;
  const r = spawnSync(BENCHRUN, ["taskset", "-c", "2,3", process.execPath, ...argv], { encoding: "utf8", env, timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
  const state = (r.stderr ?? "").match(/benchrun: state=(\w+)/)?.[1] ?? null;
  const lines = (r.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  if (!lines.length) return { ok: false, benchrun: state, error: `${r.status} ${r.signal ?? ""} ${(r.stderr ?? "").slice(-400)}` };
  return { ok: true, benchrun: state, results: lines };
}

/** tools/stats/summarize.mjs on web/ (18 measured runs planned), then the schema check of summary.json. */
function summarizeWeb() {
  const out = {};
  const sm = spawnSync(process.execPath, [path.join(TOOLS_DIR, "stats/summarize.mjs"), "--platform-dir", webDir, "--tier", "trimmed", "--planned", String(2 * VARIANTS.length * BLOCKS), "--target", "chromium-headless phone"], { encoding: "utf8", timeout: 600000 });
  out.summarize = sm.status;
  log(`summarize exit ${sm.status}: ${(sm.stdout ?? "").trim().split("\n").pop()} ${(sm.stderr ?? "").slice(-300)}`);
  const v = spawnSync(process.execPath, [path.join(TOOLS_DIR, "schema/validate.mjs"), "summary", path.join(webDir, "summary.json")], { encoding: "utf8", timeout: 60000 });
  out.validate = (v.stdout ?? "").trim().split("\n").pop();
  log(`summary.json: ${out.validate}`);
  return out;
}

/** After the evidence run: the shared checker and renderer (they take the lock themselves), then the scroll-lag experiment. */
function afterEvidence(runDir) {
  const out = {};
  const step = (name, cmd, argv, timeoutMs) => {
    const r = spawnSync(cmd, argv, { encoding: "utf8", timeout: timeoutMs });
    out[name] = r.status;
    log(`evidence ${name} exit ${r.status}: ${(r.stdout ?? "").trim().split("\n").slice(-1)[0] ?? ""}`);
  };
  step("check", process.execPath, [path.join(TOOLS_DIR, "tw/check.mjs"), "--run-dir", runDir, "--platform", "web"], 40 * 60000);
  step("render", process.execPath, [path.join(TOOLS_DIR, "replay-render/render.mjs"), "--run-dir", runDir, "--asset-map", `http://127.0.0.1:18210/assets/=${path.join(HARNESS_DIR, "../app/dist-sdk/assets")}`], 60 * 60000);
  step("scrollcheck", BENCHRUN, ["--no-quiet", process.execPath, path.join(HARNESS_DIR, "scrollcheck.mjs"), "--run-dir", runDir], 30 * 60000);
  return out;
}

async function main() {
  const plan = readJson(path.join(campaignDir, "plan.json"));
  let items = itemsOf(plan.seed);
  if (args.only) {
    const only = args.only.split(",");
    items = items.filter((it) => only.includes(it.group));
  }
  const state = readJson(statePath, { campaign: args.campaign, seed: plan.seed, decided: "lead 2026-11-28: phone main, mobile4x and desktop supplements", done: {} });
  if (args["dry-run"]) {
    const todo = items.filter((it) => !state.done[it.key]);
    const groups = {};
    for (const it of items) groups[it.group] = (groups[it.group] ?? 0) + 1;
    console.log(JSON.stringify({ total: items.length, todo: todo.length, groups }, null, 1));
    for (const it of todo.slice(0, 12)) console.log(it.key);
    return;
  }
  // One static server for the wave, on the driver's cores; each run switches it to the build it needs.
  const server = spawn("taskset", ["-c", "2,3", process.execPath, path.join(HARNESS_DIR, "serve.mjs"), "--dist", "sdk"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 2000));
  // A kill stops the server too (the run in progress, if any, is its own benchrun process and finishes on its own).
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(sig, () => {
      log(`plan stopped by ${sig}`);
      server.kill("SIGTERM");
      process.exit(130);
    });
  let noisySince = null;
  try {
    for (const it of items) {
      if (state.done[it.key]) continue;
      if (it.group === "summary") {
        state.done[it.key] = { at: new Date().toISOString(), ...summarizeWeb() };
        writeJson(statePath, state);
        continue;
      }
      let res = runOne(it);
      const summarizeRes = (rr) => (rr.ok ? rr.results.map((x) => `${x.variant ?? it.variant}${x.valid ? "" : "!"}${x.flags?.length ? `[${x.flags.join(",")}]` : ""} late ${x.maxLateMs ?? "-"}`).join("; ") : `ERROR ${rr.error}`);
      log(`${it.key} benchrun=${res.benchrun}: ${summarizeRes(res)}`);
      // repeat once: an invalid or noisy measured run (not warm-ups, not startup rounds)
      const bad = res.ok && !it.warmup && !it.evidence && res.results.some((x) => !x.valid || x.flags?.includes("noisy"));
      let retry = null;
      if (bad || !res.ok) {
        retry = runOne(it, ["--retry"]);
        log(`${it.key} retry benchrun=${retry.benchrun}: ${summarizeRes(retry)}`);
      }
      state.done[it.key] = { at: new Date().toISOString(), runs: [res, retry].filter(Boolean).flatMap((x) => (x.ok ? x.results.map((y) => ({ runId: y.runId, valid: y.valid, flags: y.flags, maxLateMs: y.maxLateMs })) : [{ error: x.error }])), benchrun: res.benchrun };
      writeJson(statePath, state);
      if (it.evidence && res.ok) state.done[it.key].after = afterEvidence(res.results[0].outDir);
      writeJson(statePath, state);
      const noisy = [res, retry].filter(Boolean).some((x) => x.benchrun === "noisy");
      if (noisy) noisySince ??= Date.now();
      else noisySince = null;
      if (noisySince && Date.now() - noisySince > NOISY_LIMIT_MS) {
        log(`STOP: benchrun has reported noisy for more than 30 minutes (since ${new Date(noisySince).toISOString()})`);
        process.exitCode = 3;
        break;
      }
    }
  } finally {
    server.kill("SIGTERM");
  }
  log("plan finished or stopped");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
