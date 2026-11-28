// Plays one scenario of shared/journey.json against the page (shared version 2 rules; 02-APP-SPEC.md §5).
//
// Timing: step `t` is ms after T0 (FM_READY). A step starts at T0 + t, never earlier. Inputs (tap, fling, drag,
// type, ...) run one after another in their own chain: if one is still running when the next is due, the next
// starts when it ends, and its lateness is logged. Checkpoints and marks run at their own time; a checkpoint waits
// for the input in progress, except one with `during: "drag"` (taken with the finger held). `waitFor` is the only
// step that waits on the app. Any step that starts more than rules.lateMs (1,500 ms) late makes the run `late`.
import fs from "node:fs";
import path from "node:path";
import { Input, sel } from "./input.mjs";
import { hidePage, showPage } from "./visibility.mjs";
import { mkdirp, sleep, sleepUntil } from "./util.mjs";

export const LATE_MS = 1500;
const INPUTS = new Set(["tap", "longPress", "fling", "drag", "release", "type", "paste", "key", "pick", "background", "foreground", "fault", "kill", "relaunch", "createRule", "deleteRule"]);
const REGIONS = ["fm-markets-chart", "fm-home-hero"];

/**
 * Boxes for boxes.json, found the way the replay probe finds them (tools/replay-render/probe.js): for a text, the
 * innermost visible element whose text contains it; for a masked id, its element; at list checkpoints, the label of
 * the first and last fully visible rows; the known regions. Logical px of the viewport.
 */
function boxesInPage(input) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const view = { width: innerWidth, height: innerHeight };
  const visible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= view.width || r.top >= view.height) return false;
    for (let e = el.parentElement; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.overflow === "visible" && cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const c = e.getBoundingClientRect();
      if (r.right <= c.left || r.bottom <= c.top || r.left >= c.right || r.top >= c.bottom) return false;
    }
    return true;
  };
  const holders = (root, text) => {
    const want = norm(text);
    const out = [];
    const walk = (el) => {
      if (el.tagName === "STYLE" || el.tagName === "SCRIPT") return;
      if (!norm(el.textContent).includes(want)) {
        if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && norm(el.value).includes(want)) out.push(el);
        return;
      }
      let inner = false;
      for (const c of el.children) {
        if (norm(c.textContent).includes(want)) {
          inner = true;
          walk(c);
        }
      }
      if (!inner) out.push(el);
    };
    walk(root);
    return out;
  };
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 };
  };
  const out = [];
  const missing = [];
  for (const text of input.shows) {
    const el = holders(document.body, text).find(visible);
    if (el) out.push({ text, role: "shows", ...rect(el) });
    else missing.push(text);
  }
  for (const id of input.masked) {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (el && visible(el)) out.push({ id, role: "masked", ...rect(el) });
  }
  if (input.list) {
    const list = document.querySelector(`[data-testid="${input.list}"]`);
    if (list) {
      // the area the rows can be seen in: the list's own box (if it scrolls) within the part of the screen between the bars
      const lr = list.getBoundingClientRect();
      const scrolls = list.scrollHeight > list.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(list).overflowY);
      const top = Math.max(input.safe.top, scrolls ? lr.top : -1e9);
      const bottom = Math.min(input.safe.bottom, scrolls ? lr.bottom : 1e9);
      const rows = [...list.querySelectorAll("[data-fm-row]")]
        .map((row) => ({ row, r: row.getBoundingClientRect() }))
        .filter(({ r }) => r.height > 0 && r.top >= top - 0.5 && r.bottom <= bottom + 0.5)
        .sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left);
      const pick = (x, role) => {
        if (!x) return;
        const label = x.row.querySelector("[data-fm-label]") || x.row;
        const text = norm(label.textContent);
        if (text && visible(label)) out.push({ text, role, ...rect(label) });
      };
      pick(rows[0], "first-row");
      if (rows.length > 1) pick(rows[rows.length - 1], "last-row");
    }
  }
  for (const id of input.regions) {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (el && visible(el)) out.push({ id, role: "region", ...rect(el) });
  }
  return { boxes: out, missing };
}

export class Driver {
  /**
   * @param {object} o
   * @param {import('playwright').Page} o.page
   * @param {object} o.cdp page CDP session
   * @param {string} o.device
   * @param {number} o.t0 epoch ms of FM_READY
   * @param {boolean} o.evidence take screenshots and boxes at checkpoints
   * @param {string} o.outDir run folder
   * @param {(line: string) => void} o.log driver.log
   * @param {object} o.hooks { fault(mode, seconds), kill(), relaunch(), rule(step) }
   * @param {object} o.rules journey.rules
   */
  constructor(o) {
    Object.assign(this, o);
    this.input = new Input(o.page, o.cdp, o.device, (l) => this.log(l));
    this.lateMs = o.rules?.lateMs ?? LATE_MS;
    this.checkpoints = [];
    this.marks = [];
    this.actions = [];
    this.boxes = {};
    this.maxLateMs = 0;
    this.lateSteps = [];
    this.failedSteps = [];
    this.deviations = [];
    this.inputChain = Promise.resolve();
    this.cpChain = Promise.resolve();
    this.screenshotScale = o.screenshotScale ?? "device";
  }

  rel(epoch) {
    return epoch - this.t0;
  }

  /** After a relaunch the journey goes on in a new page (S7e). */
  setPage(page, cdp) {
    this.page = page;
    this.cdp = cdp;
    this.input.page = page;
    this.input.cdp = cdp;
    this.input.held = null;
  }

  late(step, i, due, start) {
    const late = start - due;
    if (late > this.maxLateMs) this.maxLateMs = late;
    if (late > this.lateMs) this.lateSteps.push({ step: i, do: step.do, id: step.id ?? step.name, lateMs: late });
    return late;
  }

  async run(scenario, { untilMs } = {}) {
    const steps = scenario.steps
      .map((s, i) => ({ ...s, _i: i }))
      .filter((s) => !s.platforms || s.platforms.includes("web"))
      .sort((a, b) => a.t - b.t || a._i - b._i);
    const end = this.t0 + (untilMs ?? scenario.durationMs);
    for (const step of steps) {
      if (this.t0 + step.t > end) break;
      const due = this.t0 + step.t;
      await sleepUntil(due);
      const i = step._i;
      if (step.do === "waitFor") {
        await this.inputChain;
        await this.waitFor(step, i, due);
      } else if (step.do === "checkpoint" || step.do === "mark") {
        const waitInput = step.do === "checkpoint" && step.during !== "drag" ? this.inputChain : null;
        this.cpChain = this.cpChain.then(() => this.checkpoint(step, i, due, waitInput));
      } else if (step.do === "idle") {
        this.log(`step ${i} idle ${step.ms ?? ""} at +${step.t}`);
      } else if (INPUTS.has(step.do)) {
        this.inputChain = this.inputChain.then(() => this.act(step, i, due));
      } else {
        this.log(`step ${i} UNKNOWN do=${step.do}; skipped`);
        this.failedSteps.push({ step: i, do: step.do, error: "unknown step" });
      }
    }
    await sleepUntil(end);
    await this.inputChain;
    await this.cpChain;
    if (this.input.held) await this.input.release();
  }

  async waitFor(step, i, due) {
    const start = Date.now();
    const late = this.late(step, i, due, start);
    try {
      await this.page.locator(sel(step.id)).first().waitFor({ state: "visible", timeout: step.timeoutMs ?? 15000 });
      this.log(`step ${i} waitFor ${step.id} due=+${step.t} start=+${this.rel(start)} late=${late} took=${Date.now() - start}`);
    } catch (e) {
      this.failedSteps.push({ step: i, do: "waitFor", id: step.id, error: String(e.message ?? e).split("\n")[0] });
      this.log(`step ${i} waitFor ${step.id} FAILED after ${Date.now() - start} ms: ${String(e.message ?? e).split("\n")[0]}`);
    }
  }

  record(rec) {
    this.actions.push(rec);
  }

  async act(step, i, due) {
    const start = Date.now();
    const late = this.late(step, i, due, start);
    const base = { step: i, do: step.do, ...(step.id ? { id: step.id } : {}), dueEpochMs: due, lateMs: late };
    let detail = "";
    const inp = this.input;
    const reveal = !!step.reveal;
    try {
      switch (step.do) {
        case "tap": {
          const p = await inp.tap(step.id, { reveal });
          this.record({ ...base, ...p });
          detail = `(${p.x},${p.y})`;
          break;
        }
        case "longPress": {
          const p = await inp.longPress(step.id, step.ms, { reveal });
          this.record({ ...base, ...p });
          break;
        }
        case "fling": {
          const r = await inp.fling(step.id, step.dir, step.distance, step.durationMs, { reveal });
          this.record({ ...base, epochMs: r.epochMs, endEpochMs: r.endEpochMs, x: Math.round(r.from.x), y: Math.round(r.from.y), toX: Math.round(r.to.x), toY: Math.round(r.to.y), dir: step.dir });
          detail = `${step.dir} ${r.len}px`;
          break;
        }
        case "drag": {
          const r = await inp.drag(step.id, step.from, step.to, step.durationMs, { reveal, hold: !!step.hold });
          this.record({ ...base, epochMs: r.epochMs, endEpochMs: r.endEpochMs, x: Math.round(r.from.x), y: Math.round(r.from.y), toX: Math.round(r.to.x), toY: Math.round(r.to.y), hold: !!step.hold });
          detail = step.hold ? "held" : "";
          break;
        }
        case "release": {
          const r = await inp.release();
          this.record({ ...base, epochMs: r.epochMs });
          break;
        }
        case "type": {
          const r = await inp.type(step.text, step.perCharMs ?? this.rules?.perCharMs ?? 120);
          const focused = await this.page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null).catch(() => null);
          if (step.into && focused !== step.into) this.log(`  type: focus is on ${focused}, journey says ${step.into}`);
          this.record({ ...base, ...r, text: step.text, ...(step.into ? { into: step.into } : {}) });
          detail = `${step.text.length} chars into ${step.into ?? focused}`;
          break;
        }
        case "paste": {
          const r = await inp.paste(step.text);
          this.record({ ...base, ...r, text: step.text, ...(step.into ? { into: step.into } : {}) });
          detail = `${step.text.length} chars`;
          break;
        }
        case "key": {
          const r = await inp.key(step.name);
          this.record({ ...base, ...r, key: step.name });
          detail = step.name;
          break;
        }
        case "pick":
          detail = await this.pick(step, base);
          break;
        case "background": {
          const r = await hidePage(this.page);
          this.record({ ...base, epochMs: r.at });
          break;
        }
        case "foreground": {
          const r = await showPage(this.page);
          this.record({ ...base, epochMs: r.at });
          break;
        }
        case "fault":
          this.record({ ...base, epochMs: Date.now(), result: await this.hooks.fault(step.mode, step.seconds) });
          break;
        case "kill":
        case "relaunch":
        case "createRule":
        case "deleteRule":
          await this.hooks[step.do](step);
          this.record({ ...base, epochMs: Date.now() });
          break;
      }
      this.log(`step ${i} ${step.do} ${step.id ?? step.name ?? ""}${reveal ? " (reveal)" : ""} ${detail} due=+${step.t} start=+${this.rel(start)} late=${late} took=${Date.now() - start}`);
    } catch (e) {
      const error = String(e.message ?? e).split("\n")[0];
      this.failedSteps.push({ step: i, do: step.do, id: step.id, error });
      this.record({ ...base, epochMs: start, endEpochMs: Date.now(), error });
      this.log(`step ${i} ${step.do} ${step.id ?? ""} FAILED late=${late}: ${error}`);
    }
  }

  /** Opens the picker of `id` if it is not open, then chooses `value` with its own UI. */
  async pick(step, base) {
    const inp = this.input;
    const page = this.page;
    const v = String(step.value);
    const sheet = `[data-testid="${step.id}-sheet"]`;
    const sub = (r, extra) => this.record({ ...base, ...r, ...extra, do: extra?.do ?? "tap" });
    if ((await page.locator(sheet).count()) === 0) {
      sub(await inp.tap(step.id, { reveal: !!step.reveal }), { id: step.id });
      await page.locator(sheet).waitFor({ state: "visible", timeout: 3000 });
      await sleep(250);
    }
    if (/date/.test(step.id)) {
      const target = resolveDate(v, this.t0);
      for (let n = 0; n < 24; n++) {
        if ((await page.locator(`[data-date="${target}"]`).count()) > 0) break;
        sub(await inp.tapSelector(`[data-testid="${step.id}-next"]`), { id: `${step.id}-next` });
        await sleep(250);
      }
      sub(await inp.tapSelector(`[data-date="${target}"]`, { reveal: true }), { id: `${step.id}-${target}`, value: target });
      return `date ${target}`;
    }
    // A list picker with a filter field (the country list has 200 entries): type the value, then tap it.
    const filter = page.locator(`${sheet} [data-testid="${step.id}-filter"]`);
    if ((await filter.count()) > 0) {
      sub(await inp.tapSelector(`${sheet} [data-testid="${step.id}-filter"]`), { id: `${step.id}-filter` });
      const r = await inp.type(v, 60);
      this.record({ ...base, ...r, do: "type", text: v, into: `${step.id}-filter` });
      await sleep(200);
    }
    const esc = v.replace(/"/g, '\\"');
    sub(await inp.tapSelector(`${sheet} [role="option"][data-value="${esc}"]`, { reveal: true }), { id: `${step.id}-option`, value: v });
    return `option ${v}`;
  }

  async checkpoint(step, i, due, waitInput) {
    if (waitInput) await waitInput;
    const start = Date.now();
    const late = this.late(step, i, due, start);
    if (step.do === "mark") {
      this.marks.push({ name: step.name, epochMs: start, tMs: this.rel(start), dueEpochMs: due });
      this.log(`step ${i} mark ${step.name} due=+${step.t} at=+${this.rel(start)} late=${late}`);
      return;
    }
    const settleMs = step.settleMs ?? this.rules?.defaultSettleMs ?? 400;
    await sleep(settleMs);
    let epochMs;
    let scroll = {};
    try {
      // the device clock, and where the page and the checkpoint's list are scrolled (to measure the replay's scroll)
      const st = await this.page.evaluate((list) => {
        const el = list ? document.querySelector(`[data-testid="${list}"]`) : null;
        return { now: Date.now(), scrollY: Math.round(window.scrollY), listScrollTop: el ? Math.round(el.scrollTop) : null };
      }, step.list ?? null);
      epochMs = st.now;
      scroll = { scrollY: st.scrollY, ...(st.listScrollTop != null ? { listScrollTop: st.listScrollTop } : {}) };
    } catch {
      epochMs = Date.now();
    }
    const cp = {
      name: step.name,
      epochMs,
      tMs: this.rel(epochMs),
      scenario: this.scenarioId,
      shows: step.shows ?? [],
      hides: step.hides ?? [],
      masked: step.masked ?? [],
      ...(step.overlay ? { overlay: step.overlay } : {}),
      ...(step.list ? { list: step.list } : {}),
      ...(step.screen ? { screen: step.screen } : {}),
      ...(step.during ? { during: step.during } : {}),
      settleMs,
      ...scroll,
      dueEpochMs: due,
      startEpochMs: start,
      lateMs: late,
    };
    if (this.evidence) {
      try {
        const file = path.join(mkdirp(path.join(this.outDir, "app")), `${step.name}.png`);
        cp.shotStartEpochMs = Date.now();
        await this.page.screenshot({ path: file, caret: "initial", animations: "allow", scale: this.screenshotScale, timeout: 15000 });
        cp.shotEndEpochMs = Date.now();
        cp.screenshot = `app/${step.name}.png`;
        const b = await this.page.evaluate(boxesInPage, { shows: cp.shows, masked: cp.masked, list: step.list ?? null, regions: REGIONS, safe: await this.input.safeArea() });
        this.boxes[step.name] = b.boxes;
        if (b.missing.length) this.log(`  checkpoint ${step.name}: no visible element for ${JSON.stringify(b.missing)}`);
      } catch (e) {
        cp.screenshotError = String(e.message ?? e).split("\n")[0];
      }
    }
    this.checkpoints.push(cp);
    this.log(`step ${i} checkpoint ${step.name} due=+${step.t} start=+${this.rel(start)} late=${late} at=+${cp.tMs}${cp.screenshot ? " shot " + (cp.shotEndEpochMs - cp.shotStartEpochMs) + "ms" : ""}`);
  }

  writeFiles() {
    fs.writeFileSync(path.join(this.outDir, "checkpoints.json"), JSON.stringify(this.checkpoints, null, 2) + "\n");
    if (this.marks.length) fs.writeFileSync(path.join(this.outDir, "marks.json"), JSON.stringify(this.marks, null, 2) + "\n");
    fs.writeFileSync(path.join(this.outDir, "actions.json"), JSON.stringify(this.actions, null, 2) + "\n");
    if (this.evidence) fs.writeFileSync(path.join(this.outDir, "boxes.json"), JSON.stringify(this.boxes, null, 2) + "\n");
  }
}

/** A pick value for a date: `YYYY-MM-DD`, or `+Nd`: N days after the run's start (T0) on the device clock. */
export function resolveDate(v, t0) {
  const m = /^\+(\d+)d$/.exec(v);
  if (!m) return v;
  // The browser context runs in UTC (lib/chrome.mjs), so the app's "today" is the UTC date.
  const d = new Date(t0 + Number(m[1]) * 86400000);
  return d.toISOString().slice(0, 10);
}
