// Small helpers shared by the harness scripts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIELDTEST_DIR = path.resolve(HARNESS_DIR, "..");
export const REPO_DIR = path.resolve(FIELDTEST_DIR, "..");
/** The field-test tooling (sdk-field-test): FM_SFT_DIR, else a checkout next to this repo. A CI runner has none. */
export const SFT_DIR = process.env.FM_SFT_DIR ?? path.resolve(REPO_DIR, "..", "sdk-field-test");
export const TOOLS_DIR = path.join(SFT_DIR, "tools");
/** This repo's copy of the shared files (tools/bin/sync-shared), else the tooling's own. */
const VENDORED = path.join(FIELDTEST_DIR, "shared");
export const SHARED_VENDORED = fs.existsSync(path.join(VENDORED, "journey.json"));
export const SHARED_DIR = SHARED_VENDORED ? VENDORED : path.join(SFT_DIR, "shared");
export const FIXTURES_LOCK = SHARED_VENDORED ? path.join(VENDORED, "fixtures.lock.json") : path.join(SFT_DIR, "fixtures", "fixtures.lock.json");
/** gateway.mjs and ledger.mjs: the vendored copy, else the tooling's. */
export const GATEWAY_TOOLS = SHARED_VENDORED ? path.join(VENDORED, "gateway") : path.join(TOOLS_DIR, "gateway");
export const CACHE_DIR = path.join(os.homedir(), ".cache/sdk-field-test/web");
export const PLAYWRIGHT = path.join(REPO_DIR, "node_modules/playwright/index.mjs");

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
export const sleepUntil = (epochMs) => sleep(epochMs - Date.now());

export function parseArgs(argv, spec) {
  const out = { ...spec.defaults };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    if (spec.flags?.includes(key)) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

export const hex4 = () => crypto.randomBytes(2).toString("hex");
export const sha256File = (p) => "sha256:" + crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

export function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}
export function writeJson(p, v) {
  mkdirp(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}
export function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    if (fallback !== undefined) return fallback;
    throw e;
  }
}

/** A log file that also keeps lines in memory. */
export class LineLog {
  constructor(file, { echo = false } = {}) {
    this.file = file;
    this.lines = [];
    this.echo = echo;
    if (file) {
      mkdirp(path.dirname(file));
      this.fd = fs.openSync(file, "a");
    }
  }
  write(line) {
    const l = `${new Date().toISOString()} ${line}`;
    this.lines.push(l);
    if (this.fd !== undefined) fs.writeSync(this.fd, l + "\n");
    if (this.echo) process.stderr.write(l + "\n");
  }
  close() {
    if (this.fd !== undefined) fs.closeSync(this.fd);
    this.fd = undefined;
  }
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
export const median = (xs) => percentile([...xs].sort((a, b) => a - b), 0.5);
export const round = (x, d = 1) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 10 ** d) / 10 ** d);
