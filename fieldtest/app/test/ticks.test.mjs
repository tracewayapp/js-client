// The tick generator reproduces fixtures/reference/ticks.json (02-APP-SPEC.md §3.4, AGENT-2 step 1).
//   node --test fieldtest/app/test/   (FM_TICKS=<path> to point at another copy of the reference file)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeRng, symbolSeed, SymbolTicker, tickCents, formatCents } from "../src/rng.ts";

const REF = process.env.FM_TICKS ?? new URL("../../shared/reference/ticks.json", import.meta.url).pathname;

/** Normalises the reference file to [{ k, startCents, ticks: number[] }]. */
function series(ref) {
  const out = [];
  const add = (k, v) => {
    const ticks = Array.isArray(v) ? v : v.ticks ?? v.cents ?? v.prices;
    const start = Array.isArray(v) ? undefined : v.startCents ?? v.start;
    out.push({ k: Number(k), startCents: start, ticks: ticks.map((x) => (typeof x === "object" ? x.cents ?? x.c : x)) });
  };
  const body = ref.symbols ?? ref.series ?? ref;
  if (Array.isArray(body)) for (const s of body) add(s.k ?? s.symbol ?? s.index ?? s.seedIndex, s);
  else for (const [k, v] of Object.entries(body)) if (/^\d+$/.test(k)) add(k, v);
  return out;
}

test("generator matches the specification's arithmetic", () => {
  // Two independent implementations of the same steps must agree for many seeds.
  const ref = (seed) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) % 4294967296;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
      t = (t ^ ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0)) >>> 0;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  for (const seed of [0, 1, 20261128, symbolSeed(1), symbolSeed(299), 0xffffffff]) {
    const a = makeRng(seed);
    const b = ref(seed);
    for (let i = 0; i < 1000; i++) assert.equal(a(), b());
  }
  assert.equal(symbolSeed(0), 20261128);
  assert.equal(tickCents(10000, 0.5), 10000);
  assert.equal(formatCents(10400), "$104.00");
  assert.equal(formatCents(45849), "$458.49");
  assert.equal(formatCents(5), "$0.05");
});

test("ticks reproduce fixtures/reference/ticks.json", { skip: !fs.existsSync(REF) && `no reference file at ${REF}` }, () => {
  const ref = JSON.parse(fs.readFileSync(REF, "utf8"));
  const all = series(ref);
  assert.ok(all.length >= 3, "expected series for symbols 0, 1 and 299");
  for (const s of all) {
    const start = s.startCents ?? ref.startCents?.[s.k];
    assert.ok(Number.isFinite(start), `start price of symbol ${s.k}`);
    const t = new SymbolTicker(s.k, start);
    // The reference may or may not list the start price as tick 0.
    const first = s.ticks[0] === start && s.ticks.length > 1 && t.tick() !== s.ticks[0] ? 1 : 0;
    const t2 = new SymbolTicker(s.k, start);
    const got = s.ticks.slice(first).map(() => t2.tick());
    assert.deepEqual(got, s.ticks.slice(first), `symbol ${s.k}`);
  }
});
