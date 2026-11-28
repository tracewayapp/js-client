#!/usr/bin/env node
// Wave 4 for the web platform: the evidence runs and S7 (04-REPLAY-AND-E2E.md, AGENT-2 step 5), in the phone class.
//
//   node fieldtest/harness/wave4.mjs --campaign FT-20261128-1 [--dry-run] [--only evidence,s7,checks]
//   environment: FM_GATEWAY (http://127.0.0.1:18191), FM_LEDGER_DIR (the gateway's ledger)
//
// Each run is its own tools/bin/benchrun call (the lock is released between runs). After an evidence run the
// shared checker and renderer run on it (they take the lock themselves); after an S7 run the checker runs.
// E-42 (S7k) gets its three cases: closed at once at 50 s (the journey), closed at once 3 s after a segment
// rotation (small final segment) and the standard ending (hidden first).
// Progress: web/wave4-state.json (resumable) and web/wave4.log.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { HARNESS_DIR, mkdirp, parseArgs, readJson, SFT_DIR, TOOLS_DIR, writeJson } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { defaults: {}, flags: ["dry-run"] });
const campaignDir = path.join(SFT_DIR, "results", args.campaign ?? "");
const webDir = mkdirp(path.join(campaignDir, "web"));
const statePath = path.join(webDir, "wave4-state.json");
const logPath = path.join(webDir, "wave4.log");
const BENCHRUN = path.join(TOOLS_DIR, "bin/benchrun");

export const ITEMS = [
  ...["S1", "S2", "S3", "S4", "S5", "S6"].map((s) => ({ group: "evidence", key: `ev|${s}|stream-img`, argv: ["--scenario", s, "--variant", "stream-img", "--evidence"] })),
  { group: "evidence", key: "ev|S3-svg|stream-img", argv: ["--scenario", "S3", "--chart", "svg", "--variant", "stream-img", "--evidence"] },
  { group: "evidence", key: "ev|S6|buffer", argv: ["--scenario", "S6", "--variant", "buffer", "--evidence"] },
  ...["S7a", "S7b", "S7c", "S7d", "S7e", "S7f", "S7g", "S7h", "S7i", "S7j"].map((s) => ({ group: "s7", key: `s7|${s}`, argv: ["--scenario", s] })),
  { group: "s7", key: "s7|S7k|close-now-50s", argv: ["--scenario", "S7k", "--ending", "close-now"] },
  { group: "s7", key: "s7|S7k|close-now-33s", argv: ["--scenario", "S7k", "--ending", "close-now", "--until-ms", "33000"] },
  { group: "s7", key: "s7|S7k|standard", argv: ["--scenario", "S7k", "--ending", "standard"] },
];

const log = (line) => {
  const l = `${new Date().toISOString()} ${line}`;
  fs.appendFileSync(logPath, l + "\n");
  console.log(l);
};

function node(argv, timeoutMs) {
  return spawnSync(process.execPath, argv, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
}

function main() {
  let items = ITEMS;
  if (args.only) items = items.filter((it) => args.only.split(",").includes(it.group));
  const state = readJson(statePath, { campaign: args.campaign, done: {} });
  if (args["dry-run"]) {
    for (const it of items) console.log(`${state.done[it.key] ? "[done] " : ""}${it.key}: run.mjs ${it.argv.join(" ")} --device phone`);
    return;
  }
  for (const it of items) {
    if (state.done[it.key]) continue;
    const argv = [path.join(HARNESS_DIR, "run.mjs"), "--campaign", args.campaign, "--device", "phone", "--block", "0", ...it.argv];
    const r = spawnSync(BENCHRUN, ["taskset", "-c", "2,3", process.execPath, ...argv], { encoding: "utf8", timeout: 40 * 60000, stdio: ["ignore", "pipe", "pipe"] });
    const out = (r.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))[0];
    if (!out) {
      log(`${it.key}: ERROR ${r.status} ${(r.stderr ?? "").slice(-300)}`);
      state.done[it.key] = { error: (r.stderr ?? "").slice(-300) };
      writeJson(statePath, state);
      continue;
    }
    log(`${it.key}: ${out.runId} valid=${out.valid} flags=${out.flags.join(",")} late=${out.maxLateMs} session=${out.sessionId}`);
    const entry = { runId: out.runId, outDir: out.outDir, valid: out.valid, flags: out.flags };
    // The shared checker (it re-runs itself under benchrun), then for evidence runs the renderer.
    const ck = node([path.join(TOOLS_DIR, "tw/check.mjs"), "--run-dir", out.outDir, "--platform", "web"], 40 * 60000);
    entry.check = ck.status;
    log(`${it.key}: check exit ${ck.status}: ${(ck.stdout ?? "").trim().split("\n").pop()}`);
    if (it.group === "evidence") {
      const rd = node([path.join(TOOLS_DIR, "replay-render/render.mjs"), "--run-dir", out.outDir, "--asset-map", `http://127.0.0.1:18210/assets/=${path.join(HARNESS_DIR, "../app/dist-sdk/assets")}`], 60 * 60000);
      entry.render = rd.status;
      log(`${it.key}: render exit ${rd.status}: ${(rd.stdout ?? "").trim().split("\n").pop()}`);
    }
    state.done[it.key] = entry;
    writeJson(statePath, state);
  }
  log("wave 4 runs finished");
}

main();
