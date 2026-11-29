#!/usr/bin/env node
// The web field test on a GitHub runner (.github/workflows/fieldtest.yml, one job per scenario): the same run.mjs as
// on a workstation, without the measurement lock (the runner runs nothing else), with the gateway of fieldtest/shared
// in capture mode on 127.0.0.1:18190. Chromium headless at the phone class, pinned to cores 0-1 (bin/chrome-pinned.sh);
// the driver runs on cores 2-3.
//
//   node fieldtest/harness/ci.mjs --mode smoke|plan --scenario S1 --campaign FT-x --results <dir> --ledger <dir>
//        [--variants off,off2,core,buffer,stream-img] [--repetitions 1] [--evidence true] [--seed 1]
//
// smoke:    S1 runs one block of off, off2 and stream-img; S6 runs one stream-img evidence run.
// plan:     per scenario a warm-up block (block 0, flag warmup), then `repetitions` blocks of `variants`, each block
//           in the seeded order of plan.mjs (lib/order.mjs); with --evidence true every run is an evidence run.
//           S0 is the startup procedure instead (loadtest.mjs): `--startup-rounds` rounds (10), each loading the app
//           cold once in every variant.
// evidence: one stream-img evidence run of the scenario.
// quick:    one block (block 1) of `variants` in the order given, without a warm-up: the short benchmark.
// Writes <results>/<campaign>/web@ci/ci-<scenario>.json (what ran, and how) and exits 1 if a run failed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { orderFor } from "./lib/order.mjs";
import { HARNESS_DIR, mkdirp, parseArgs, writeJson } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { defaults: { mode: "smoke", variants: "off,off2,stream-img", repetitions: "1", evidence: "false", seed: "1", gateway: "http://127.0.0.1:18190", "startup-rounds": "10" }, flags: [] });
for (const k of ["scenario", "campaign", "results", "ledger"]) {
  if (!args[k]) {
    console.error(`ci.mjs: --${k} is required`);
    process.exit(2);
  }
}
const PLATFORM = "web@ci";
const DEVICE = "phone";
const DURATION_S = { S0: 70, S1: 75, S2: 60, S3: 90, S4: 60, S5: 90, S6: 300 };
const scenario = args.scenario;
const seed = Number(args.seed) >>> 0;

/** The runs of this job, in the order they run. */
function plan() {
  if (args.mode === "evidence") return [{ variant: "stream-img", block: 0, order: 0, evidence: true }];
  if (args.mode === "quick")
    return args.variants.split(",").map((v) => v.trim()).filter(Boolean).map((variant, order) => ({ variant, block: 1, order }));
  if (args.mode === "plan" && scenario === "S0") {
    return Array.from({ length: Number(args["startup-rounds"]) }, (_, i) => ({ startupRound: i + 1 }));
  }
  if (args.mode === "smoke") {
    if (scenario === "S6") return [{ variant: "stream-img", block: 0, order: 0, evidence: true }];
    return orderFor(seed, scenario, DEVICE, 1, ["off", "off2", "stream-img"]).map((variant, order) => ({ variant, block: 1, order }));
  }
  const variants = args.variants.split(",").map((v) => v.trim()).filter(Boolean);
  const evidence = args.evidence === "true";
  const runs = [];
  for (let block = 0; block <= Number(args.repetitions); block++)
    orderFor(seed, scenario, DEVICE, block, variants).forEach((variant, order) => runs.push({ variant, block, order, warmup: block === 0, evidence }));
  return runs;
}

const out = mkdirp(path.join(args.results, args.campaign, PLATFORM));
const summary = {
  campaign: args.campaign,
  platform: PLATFORM,
  scenario,
  mode: args.mode,
  seed,
  sdkCommit: process.env.FM_SDK_COMMIT ?? null,
  runner: { cores: os.cpus().length, memoryMb: Math.round(os.totalmem() / 1048576), node: process.version },
  runs: [],
};
let failed = 0;
/** One startup round (loadtest.mjs): every variant loaded cold once, in the round's seeded order. */
function startupRound(round) {
  const argv = [
    "-c", "2,3", process.execPath, path.join(HARNESS_DIR, "loadtest.mjs"),
    "--campaign", args.campaign, "--results-root", args.results, "--platform", PLATFORM,
    "--round", String(round), "--variants", args.variants, "--device", DEVICE, "--seed", String(seed),
    "--gateway", args.gateway, "--ledger-dir", args.ledger,
  ];
  const started = Date.now();
  const r = spawnSync("taskset", argv, { encoding: "utf8", timeout: 30 * 60000, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, BENCHRUN_STATE: "ci" } });
  const loads = (r.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { round, exit: r.status, signal: r.signal, seconds: Math.round((Date.now() - started) / 1000), loads };
}

for (const run of plan()) {
  if (run.startupRound) {
    const entry = startupRound(run.startupRound);
    if (entry.exit !== 0 || entry.loads.length !== args.variants.split(",").length) failed++;
    summary.runs.push(entry);
    console.log(JSON.stringify(entry));
    writeJson(path.join(out, `ci-${scenario}.json`), summary);
    continue;
  }
  const argv = [
    "-c", "2,3", process.execPath, path.join(HARNESS_DIR, "run.mjs"),
    "--campaign", args.campaign, "--results-root", args.results, "--platform", PLATFORM,
    "--scenario", scenario, "--variant", run.variant, "--device", DEVICE,
    "--block", String(run.block), "--order", String(run.order),
    "--gateway", args.gateway, "--ledger-dir", args.ledger, "--sampler", "internal",
  ];
  if (run.warmup) argv.push("--warmup");
  if (run.evidence) argv.push("--evidence");
  const started = Date.now();
  const r = spawnSync("taskset", argv, {
    encoding: "utf8",
    timeout: ((DURATION_S[scenario] ?? 120) + 900) * 1000,
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, BENCHRUN_STATE: "ci" },
  });
  const line = (r.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
  let result = null;
  try {
    result = line ? JSON.parse(line) : null;
  } catch {
    result = null;
  }
  if (!result || r.status !== 0) failed++;
  const entry = { ...run, exit: r.status, signal: r.signal, seconds: Math.round((Date.now() - started) / 1000), ...(result ?? { error: (r.stdout ?? "").slice(-400) }) };
  summary.runs.push(entry);
  console.log(JSON.stringify(entry));
  writeJson(path.join(out, `ci-${scenario}.json`), summary);
}
process.exit(failed ? 1 : 0);
