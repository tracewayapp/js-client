#!/usr/bin/env node
// The replay scroll-lag experiment (lead, 2026-11-28), on a rendered evidence run:
//
//   tools/bin/benchrun node fieldtest/harness/scrollcheck.mjs --run-dir <evidence run dir>
//
// For every checkpoint, the page's vertical scroll four ways:
//   real      window.scrollY in the app at the checkpoint (checkpoints.json, recorded by the driver)
//   recorded  the last document scroll the recording holds at the replay position: the latest scroll event (id 1)
//             or full snapshot initialOffset at or before it
//   replay    the replay iframe's scrollY after rrweb-player's goto alone, and after the renderer's full seek()
//             (goto, animations frozen, pictures and fonts awaited: tools/replay-render/shots.mjs)
//   room      the replayed document's scrollHeight and the most it can scroll (scrollHeight - innerHeight)
// and the same for the checkpoint's list (scrollTop), where it has one. Writes scroll-lag.json in the run folder.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, readJson, TOOLS_DIR, writeJson } from "./lib/util.mjs";

const { launch, openRenderPage, seek, replaySize } = await import(path.join(TOOLS_DIR, "replay-render/shots.mjs"));
const args = parseArgs(process.argv.slice(2), { defaults: {}, flags: [] });
const runDir = path.resolve(args["run-dir"]);
const events = readJson(path.join(runDir, "events.json"));
const compare = readJson(path.join(runDir, "compare.json"));
const cps = readJson(path.join(runDir, "checkpoints.json"));
const first = events[0].timestamp;
const real = new Map(cps.map((c) => [c.name, c]));

/** The last scroll of node `id` the recording holds at absolute time `at`: a scroll event, or (for the document) a full snapshot's offset. */
function recordedAt(id, at) {
  let y = null;
  let src = null;
  for (const e of events) {
    if (e.timestamp > at) break;
    if (id === 1 && e.type === 2 && e.data?.initialOffset) {
      y = e.data.initialOffset.top;
      src = `snapshot +${((e.timestamp - first) / 1000).toFixed(2)} s`;
    } else if (e.type === 3 && e.data?.source === 3 && e.data.id === id) {
      y = e.data.y;
      src = `scroll +${((e.timestamp - first) / 1000).toFixed(2)} s`;
    }
  }
  return { y, src };
}

const readReplay = (page, list) =>
  page.evaluate((list) => {
    const frame = document.querySelector(".replayer-wrapper iframe");
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    const out = { scrollY: Math.round(win.scrollY), scrollHeight: doc.documentElement.scrollHeight, innerHeight: win.innerHeight };
    out.maxScroll = out.scrollHeight - out.innerHeight;
    if (list) {
      const el = doc.querySelector(`[data-testid="${list}"]`);
      if (el) {
        out.listScrollTop = Math.round(el.scrollTop);
        out.listMaxScroll = el.scrollHeight - el.clientHeight;
        try {
          out.listId = window.player.getReplayer().getMirror().getId(el);
        } catch {
          out.listId = null;
        }
      }
    }
    return out;
  }, list);

const browser = await launch();
const rows = [];
try {
  const page = await openRenderPage(browser, runDir, replaySize(events));
  for (const c of compare.checkpoints) {
    const r = real.get(c.name) ?? {};
    const at = first + c.offsetMs;
    await page.evaluate((t) => window.player.goto(t, false), c.offsetMs);
    await page.waitForTimeout(50);
    const quick = await readReplay(page, r.list);
    await seek(page, c.offsetMs);
    const full = await readReplay(page, r.list);
    const rec = recordedAt(1, at);
    const row = {
      name: c.name,
      tMs: c.tMs,
      offsetMs: c.offsetMs,
      realY: r.scrollY ?? null,
      recordedY: rec.y,
      recordedFrom: rec.src,
      replayYAfterGoto: quick.scrollY,
      replayYAfterSeek: full.scrollY,
      replayScrollHeight: full.scrollHeight,
      replayMaxScroll: full.maxScroll,
    };
    if (r.list) {
      const lrec = full.listId != null ? recordedAt(full.listId, at) : { y: null, src: null };
      Object.assign(row, { list: r.list, realListTop: r.listScrollTop ?? null, recordedListTop: lrec.y, recordedListFrom: lrec.src, replayListTop: full.listScrollTop ?? null, replayListMax: full.listMaxScroll ?? null });
    }
    row.recordingLagPx = row.realY != null && row.recordedY != null ? row.realY - row.recordedY : null;
    row.replayLagPx = row.recordedY != null ? row.recordedY - row.replayYAfterSeek : null;
    row.clampedByHeight = row.recordedY != null && row.replayMaxScroll < row.recordedY - 1;
    rows.push(row);
  }
} finally {
  await browser.close();
}
const bad = (k, tol = 8) => rows.filter((r) => r[k] != null && Math.abs(r[k]) > tol);
const summary = {
  run: path.basename(runDir),
  checkpoints: rows.length,
  recordingLag: { over8px: bad("recordingLagPx").length, worst: Math.max(0, ...rows.map((r) => Math.abs(r.recordingLagPx ?? 0))) },
  replayLag: { over8px: bad("replayLagPx").length, worst: Math.max(0, ...rows.map((r) => Math.abs(r.replayLagPx ?? 0))), clampedByHeight: rows.filter((r) => r.clampedByHeight).length },
  gotoVsSeek: rows.filter((r) => r.replayYAfterGoto !== r.replayYAfterSeek).length,
};
writeJson(path.join(runDir, "scroll-lag.json"), { summary, rows });
console.log(JSON.stringify(summary));
for (const r of rows) console.log(`${r.name.padEnd(22)} real ${String(r.realY).padStart(5)} rec ${String(r.recordedY).padStart(5)} replay ${String(r.replayYAfterSeek).padStart(5)} (goto ${r.replayYAfterGoto}) max ${r.replayMaxScroll}${r.list ? ` | ${r.list} real ${r.realListTop} rec ${r.recordedListTop} replay ${r.replayListTop}` : ""}`);
