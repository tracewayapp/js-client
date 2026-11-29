// Real input for the journey steps (shared/journey.json rules; 02-APP-SPEC.md §5.2).
// mobile4x: touch through CDP Input.dispatchTouchEvent (Chromium turns these into scroll and fling gestures as for
// a finger); events go out on schedule without waiting for the page, as a finger does not wait for the app.
// desktop: mouse clicks and drags; flings are mouse-wheel events with the same total distance.
// Every method returns the device-clock time the input was sent (epochMs) and, for taps, the point (logical px).
import { DEVICES, TOP_BAR_H } from "./chrome.mjs";
import { sleep, sleepUntil } from "./util.mjs";

const STEP_MS = 1000 / 60;
/** Chromium does not scroll the first few pixels of a touch drag (touch slop); a reveal drag adds them. */
const TOUCH_SLOP = 16;
export const sel = (id) => `[data-testid="${id}"]`;

/** Where a scroll is needed to show `el` fully (runs in the page). */
function revealPlan(el, s) {
  const r = el.getBoundingClientRect();
  const clipBox = (c) => {
    const cr = c.getBoundingClientRect();
    return { left: Math.max(cr.left, 0), right: Math.min(cr.right, innerWidth), top: Math.max(cr.top, s.top), bottom: Math.min(cr.bottom, s.bottom) };
  };
  const need = (lo, hi, a, b) => {
    // content must move by this much (positive: towards the end) so [a, b] fits in [lo, hi] with a margin
    const m = 8;
    if (a >= lo - 0.5 && b <= hi + 0.5) return 0; // already fully inside
    if (b - a > hi - lo - 2 * m) return a < lo + m || a > hi - m ? a - (lo + m) : 0;
    if (a < lo + m) return a - (lo + m);
    if (b > hi - m) return b - (hi - m);
    return 0;
  };
  for (let c = el.parentElement; c && c !== document.body && c !== document.documentElement; c = c.parentElement) {
    const cs = getComputedStyle(c);
    const sy = /(auto|scroll)/.test(cs.overflowY) && c.scrollHeight > c.clientHeight + 1;
    const sx = /(auto|scroll)/.test(cs.overflowX) && c.scrollWidth > c.clientWidth + 1;
    if (!sy && !sx) continue;
    const box = clipBox(c);
    const dy = sy ? need(box.top, box.bottom, r.top, r.bottom) : 0;
    const dx = sx ? need(box.left, box.right, r.left, r.right) : 0;
    if (!dx && !dy) continue;
    // the container itself must be on screen to be dragged; otherwise the page scrolls first
    if (box.bottom - box.top < 48 || box.right - box.left < 48) break;
    return { kind: "element", dx, dy, box };
  }
  // in a fixed bar or an overlay: the page's scroll does not move it
  for (let e = el; e && e.nodeType === 1; e = e.parentElement) if (getComputedStyle(e).position === "fixed") return { kind: "fixed", dx: 0, dy: 0, box: null };
  const box = { left: 0, right: innerWidth, top: s.top, bottom: s.bottom };
  return { kind: "window", dx: 0, dy: need(box.top, box.bottom, r.top, r.bottom), box };
}

/**
 * A start point for a reveal drag inside `box` that pans the intended scroller: the element under the finger must
 * not sit in another scroller of that axis (it would take the drag) nor forbid panning (touch-action). Runs in the
 * page on the target element.
 */
function dragStart(target, { box, axis, sign, len, inner }) {
  // the scroller to pan: the target's nearest ancestor that scrolls in this axis (inner), or the page
  let scroller = null;
  if (inner)
    for (let c = target.parentElement; c && c !== document.body; c = c.parentElement) {
      const cs = getComputedStyle(c);
      if (axis === "y" ? /(auto|scroll)/.test(cs.overflowY) && c.scrollHeight > c.clientHeight + 1 : /(auto|scroll)/.test(cs.overflowX) && c.scrollWidth > c.clientWidth + 1) {
        scroller = c;
        break;
      }
    }
  const pans = (x, y) => {
    let el = document.elementFromPoint(x, y);
    // never start on a control: a finger on a slider or a field changes it (a slider jumps to the touch point)
    if (el && el.closest("input, textarea, select, button, a, label, [role=button], [role=slider], [role=switch], [contenteditable]")) return false;
    for (; el && el !== document.documentElement; el = el.parentElement) {
      if (el === scroller) return true;
      const cs = getComputedStyle(el);
      const ta = cs.touchAction;
      if (ta === "none" || (axis === "y" && /pan-x/.test(ta) && !/pan-y/.test(ta)) || (axis === "x" && /pan-y/.test(ta) && !/pan-x/.test(ta))) return false;
      const scrolls = axis === "y" ? /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1 : /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (scrolls) return false;
    }
    return !scroller;
  };
  const lo = axis === "y" ? box.top : box.left;
  const hi = axis === "y" ? box.bottom : box.right;
  const across = axis === "y" ? [0.5, 0.2, 0.8, 0.05, 0.95].map((f) => box.left + (box.right - box.left) * f) : [0.5, 0.3, 0.7].map((f) => box.top + (box.bottom - box.top) * f);
  // finger moving towards lower coordinates (sign < 0) starts high and needs room below it, and the reverse
  for (let d = 20; d < hi - lo - 40; d += 24) {
    const along = sign < 0 ? hi - d : lo + d;
    const room = sign < 0 ? along - lo - 10 : hi - 10 - along;
    if (room < Math.min(len, 60)) break;
    for (const c of across) {
      const p = axis === "y" ? { x: c, y: along } : { x: along, y: c };
      if (pans(p.x, p.y)) return { ...p, room };
    }
  }
  return null;
}

export class Input {
  constructor(page, cdp, device, log) {
    this.page = page;
    this.cdp = cdp;
    this.device = device;
    this.d = DEVICES[device];
    this.log = log;
    this.touchId = 1;
    this.held = null;
  }

  get viewport() {
    return this.d.viewport;
  }

  /**
   * The part of the viewport not covered by the app's fixed full-width bars (top bar, bottom navigation, the product
   * page's add-to-cart bar), measured on the page as it is now.
   */
  async safeArea() {
    return this.page
      .evaluate(() => {
        let top = 0;
        let bottom = innerHeight;
        for (const el of document.querySelectorAll(".fm-topbar, .fm-nav, .fm-addbar")) {
          const cs = getComputedStyle(el);
          if (cs.position !== "fixed" || cs.display === "none") continue;
          const r = el.getBoundingClientRect();
          if (r.width < innerWidth * 0.8 || r.height <= 0) continue;
          if (r.top < innerHeight / 3) top = Math.max(top, r.bottom);
          else bottom = Math.min(bottom, r.top);
        }
        return { top: top + 2, bottom: bottom - 2 };
      })
      .catch(() => ({ top: TOP_BAR_H + 2, bottom: this.viewport.height - this.d.navH - 2 }));
  }

  /** Sends a touch event without waiting for the page to handle it. */
  touch(type, points) {
    return this.cdp
      .send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: this.touchId, radiusX: 4, radiusY: 4, force: 1 })),
      })
      .catch((e) => this.log?.(`  touch ${type} failed: ${e.message}`));
  }

  /** The visible part of the element and whether its centre is hit (not under a bar or overlay). */
  async hitBox(loc, s) {
    s ??= await this.safeArea();
    return loc.evaluate((el, s) => {
      const r = el.getBoundingClientRect();
      const clip = (top, bottom) => ({ x: Math.max(r.left, 0), y: Math.max(r.top, top), right: Math.min(r.right, innerWidth), bottom: Math.min(r.bottom, bottom) });
      const hits = (c) => {
        if (c.right - c.x < 1 || c.bottom - c.y < 1) return false;
        const h = document.elementFromPoint((c.x + c.right) / 2, (c.y + c.bottom) / 2);
        return !!h && (h === el || el.contains(h));
      };
      let c = clip(s.top, s.bottom);
      if (!hits(c)) c = clip(0, innerHeight);
      const full = r.top >= s.top - 0.5 && r.bottom <= s.bottom + 0.5 && r.left >= -0.5 && r.right <= innerWidth + 0.5;
      return { hit: hits(c), full, x: c.x, y: c.y, width: Math.max(0, c.right - c.x), height: Math.max(0, c.bottom - c.y) };
    }, s);
  }

  /**
   * `reveal`: make the element fully visible by dragging its scroll container with a finger (never a programmatic
   * scroll): slow drags that stop before lifting, so nothing flings. Falls back to a programmatic scroll only if
   * eight drags were not enough, and says so.
   */
  async reveal(loc, label) {
    const s = await this.safeArea();
    const t0 = Date.now();
    let drags = 0;
    let last = null;
    for (; drags < 8; drags++) {
      const plan = await loc.evaluate(revealPlan, s);
      if (!plan.dx && !plan.dy) break;
      // no progress since the last drag: the container cannot scroll further
      if (last && Math.abs((last.dy || last.dx) - (plan.dy || plan.dx)) < 2) break;
      last = plan;
      const b = plan.box;
      const axis = plan.dy ? "y" : "x";
      const need = Math.abs(plan.dy || plan.dx) + TOUCH_SLOP;
      // content forward (positive need): the finger moves towards lower coordinates
      const sign = (plan.dy || plan.dx) > 0 ? -1 : 1;
      const start = await loc.evaluate(dragStart, { box: b, axis, sign, len: need, inner: plan.kind === "element" });
      if (!start) {
        this.log?.(`  reveal ${label}: no place to drag from in ${JSON.stringify(b)}`);
        break;
      }
      const len = Math.min(need, start.room);
      const from = { x: start.x, y: start.y };
      const to = axis === "y" ? { x: from.x, y: from.y + sign * len } : { x: from.x + sign * len, y: from.y };
      await this.slowDrag(from, to);
    }
    let hb = await this.hitBox(loc);
    if (!hb.full && !hb.hit) {
      await loc.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
      await sleep(150);
      hb = await this.hitBox(loc);
      this.log?.(`  reveal ${label}: ${drags} drag(s) were not enough; FELL BACK to a programmatic scroll (deviation)`);
    } else if (drags) this.log?.(`  reveal ${label}: ${drags} drag(s), ${Date.now() - t0} ms`);
    return { drags, ms: Date.now() - t0 };
  }

  /** A slow finger drag that rests before lifting, so the list does not fling. */
  async slowDrag(from, to) {
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const ms = Math.max(120, Math.min(420, dist / 1.6));
    if (this.d.touch) await this.path(from, to, ms, { rest: 120 });
    else await this.page.mouse.wheel(from.x - to.x, from.y - to.y);
    await sleep(80);
  }

  /** The element's touch box; with `reveal` it is first scrolled fully into view by touch. */
  async target(id, { reveal = false } = {}) {
    return this.targetLocator(this.page.locator(sel(id)).first(), id, reveal);
  }

  /**
   * A row of a virtualized list is in the DOM only near the view. With `reveal`, a target whose id ends in a number
   * that is not there yet is brought in by dragging its list with a finger towards it: the direction from the
   * numbers of the rows of the same list that are there (fm-feed-row-5004 → fm-feed-row-*). Then `reveal` as usual.
   */
  async bringIntoDom(loc, label) {
    const m = /^(.*\D)(\d+)$/.exec(label ?? "");
    if (!m) return 0;
    let drags = 0;
    for (; drags < 12 && !(await loc.count()); drags++) {
      const plan = await this.page.evaluate(({ prefix, n }) => {
        const rows = [...document.querySelectorAll(`[data-testid^="${prefix}"]`)]
          .map((el) => ({ el, n: Number(el.getAttribute("data-testid").slice(prefix.length)) }))
          .filter((r) => Number.isInteger(r.n));
        if (!rows.length) return null;
        const ns = rows.map((r) => r.n);
        const dir = n > Math.max(...ns) ? 1 : n < Math.min(...ns) ? -1 : 0;
        let scroller = rows[0].el.parentElement;
        while (scroller && scroller !== document.body) {
          const cs = getComputedStyle(scroller);
          if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 1) break;
          scroller = scroller.parentElement;
        }
        const r = (scroller && scroller !== document.body ? scroller : document.documentElement).getBoundingClientRect();
        const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
        return { dir, x: r.left + Math.min(r.width, innerWidth) / 2, top, bottom };
      }, { prefix: m[1], n: Number(m[2]) });
      if (!plan || !plan.dir) break;
      const h = plan.bottom - plan.top;
      // content forward: the finger moves up
      const from = { x: plan.x, y: plan.dir > 0 ? plan.top + h * 0.75 : plan.top + h * 0.25 };
      const to = { x: plan.x, y: plan.dir > 0 ? plan.top + h * 0.25 - TOUCH_SLOP : plan.top + h * 0.75 + TOUCH_SLOP };
      await this.slowDrag(from, to);
    }
    if (drags) this.log?.(`  reveal ${label}: ${drags} drag(s) to bring it into the list`);
    return drags;
  }

  async targetLocator(loc, label, reveal = false) {
    if (reveal && !(await loc.count())) await this.bringIntoDom(loc, label);
    await loc.waitFor({ state: "attached", timeout: 5000 });
    if (reveal) await this.reveal(loc, label);
    let t = await this.hitBox(loc);
    if (!t.hit) {
      // the journey says the element is there; it is not hittable, so bring it into view the same way and log it
      this.log?.(`  ${label} not hittable without reveal; revealing (unplanned)`);
      await this.reveal(loc, label);
      t = await this.hitBox(loc);
    }
    if (!(t.width > 0 && t.height > 0)) throw new Error(`${label} is not on screen`);
    return t;
  }

  async tapAt(x, y) {
    const epochMs = Date.now();
    if (this.d.touch) {
      this.touchId += 1;
      const a = this.touch("touchStart", [{ x, y }]);
      await sleep(50);
      await Promise.all([a, this.touch("touchEnd", [])]);
    } else {
      await this.page.mouse.click(x, y, { delay: 50 });
    }
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, epochMs, endEpochMs: Date.now() };
  }

  async tap(id, opts = {}) {
    const b = await this.target(id, opts);
    return this.tapAt(b.x + b.width / 2, b.y + b.height / 2);
  }

  /** A tap on an element found by a CSS selector (picker options, calendar days). */
  async tapSelector(selector, opts = {}) {
    const b = await this.targetLocator(this.page.locator(selector).first(), selector, opts.reveal);
    return this.tapAt(b.x + b.width / 2, b.y + b.height / 2);
  }

  async longPress(id, ms = 800, opts = {}) {
    const b = await this.target(id, opts);
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    const epochMs = Date.now();
    if (this.d.touch) {
      this.touchId += 1;
      const a = this.touch("touchStart", [{ x, y }]);
      await sleep(ms);
      await Promise.all([a, this.touch("touchEnd", [])]);
    } else {
      await this.page.mouse.move(x, y);
      await this.page.mouse.down();
      await sleep(ms);
      await this.page.mouse.up();
    }
    return { x: Math.round(x), y: Math.round(y), epochMs, endEpochMs: Date.now() };
  }

  /**
   * A finger along a straight line, 60 points a second, released at the end unless `hold` (then `release()` lifts
   * it). `rest` keeps the finger still for that long before lifting, so the gesture ends without velocity.
   */
  async path(from, to, durationMs, { hold = false, rest = 0 } = {}) {
    const n = Math.max(2, Math.round(durationMs / STEP_MS));
    const t0 = Date.now();
    const at = (i) => ({ x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n });
    if (this.d.touch) {
      this.touchId += 1;
      const sent = [this.touch("touchStart", [from])];
      for (let i = 1; i <= n; i++) {
        await sleepUntil(t0 + i * STEP_MS);
        sent.push(this.touch("touchMove", [at(i)]));
      }
      if (rest) await sleep(rest);
      if (hold) {
        this.held = { touch: true, at: to };
        await Promise.all(sent);
        return t0;
      }
      sent.push(this.touch("touchEnd", []));
      await Promise.all(sent);
    } else {
      await this.page.mouse.move(from.x, from.y);
      await this.page.mouse.down();
      for (let i = 1; i <= n; i++) {
        await sleepUntil(t0 + i * STEP_MS);
        const p = at(i);
        await this.page.mouse.move(p.x, p.y);
      }
      if (rest) await sleep(rest);
      if (hold) {
        this.held = { touch: false, at: to };
        return t0;
      }
      await this.page.mouse.up();
    }
    return t0;
  }

  /** Lifts a finger left down by `drag` with `hold`. */
  async release() {
    if (!this.held) return { epochMs: Date.now(), note: "nothing held" };
    const epochMs = Date.now();
    if (this.held.touch) await this.touch("touchEnd", []);
    else await this.page.mouse.up();
    this.held = null;
    return { epochMs };
  }

  /** A fling: `dir` is the direction the finger moves (up scrolls a list towards its end). */
  async fling(id, dir = "up", distance = 0.6, durationMs = 250, opts = {}) {
    let b = await this.target(id, opts);
    const vertical = dir === "up" || dir === "down";
    // An element the page scrolls (not a scroller itself, like the Home grid or the product reviews): the gesture
    // uses the page's scroll area, as a finger on a phone flings the screen, not the sliver of the list in view.
    const loc = this.page.locator(sel(id)).first();
    const ownScroller = await loc.evaluate((el, vertical) => {
      for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (vertical ? /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 1 : /(auto|scroll)/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 1) return true;
      }
      return false;
    }, vertical);
    if (!ownScroller && vertical) {
      const s = await this.safeArea();
      b = { x: b.x, width: b.width, y: s.top, height: s.bottom - s.top };
    }
    const len = (vertical ? b.height : b.width) * Math.min(0.9, Math.max(0.05, distance));
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const sign = dir === "up" || dir === "left" ? -1 : 1;
    const from = vertical ? { x: cx, y: cy - (sign * len) / 2 } : { x: cx - (sign * len) / 2, y: cy };
    const to = vertical ? { x: cx, y: cy + (sign * len) / 2 } : { x: cx + (sign * len) / 2, y: cy };
    let epochMs;
    if (this.d.touch) {
      epochMs = await this.path(from, to, durationMs);
    } else {
      // Wheel: content moves opposite to the finger.
      await this.page.mouse.move(cx, cy);
      const n = Math.max(1, Math.round(durationMs / STEP_MS));
      epochMs = Date.now();
      const dy = vertical ? -sign * len : 0;
      const dx = vertical ? 0 : -sign * len;
      for (let i = 1; i <= n; i++) {
        await this.page.mouse.wheel(dx / n, dy / n);
        await sleepUntil(epochMs + i * STEP_MS);
      }
    }
    return { from, to, len: Math.round(len), epochMs, endEpochMs: Date.now() };
  }

  /** A drag between two points given as fractions of the element ({x, y} or [x, y]). */
  async drag(id, from = { x: 0.1, y: 0.5 }, to = { x: 0.9, y: 0.5 }, durationMs = 1000, opts = {}) {
    const b = await this.target(id, { reveal: opts.reveal });
    const f = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : p);
    const pt = (p) => ({ x: b.x + b.width * f(p).x, y: b.y + b.height * f(p).y });
    const epochMs = await this.path(pt(from), pt(to), durationMs, { hold: !!opts.hold });
    return { from: pt(from), to: pt(to), epochMs, endEpochMs: Date.now() };
  }

  async type(text, perCharMs = 120) {
    const epochMs = Date.now();
    await this.page.keyboard.type(text, { delay: perCharMs });
    return { epochMs, endEpochMs: Date.now() };
  }

  async paste(text) {
    const epochMs = Date.now();
    await this.page.keyboard.insertText(text);
    return { epochMs, endEpochMs: Date.now() };
  }

  async key(name) {
    const epochMs = Date.now();
    const keys = { enter: "Enter", tab: "Tab", escape: "Escape" };
    if (name === "back") await this.page.goBack({ waitUntil: "commit", timeout: 5000 }).catch(() => {});
    else await this.page.keyboard.press(keys[name] ?? name);
    return { epochMs, endEpochMs: Date.now() };
  }
}
