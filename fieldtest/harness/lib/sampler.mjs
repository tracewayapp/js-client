// Reads /proc for the renderer and for every Chromium process, once a second (03-MEASUREMENT.md §3.1).
// Used directly by the harness when the shared sampler is not available, and for the T0 / end CPU readings.
import fs from "node:fs";
import { processTree } from "./chrome.mjs";

export const CLK_TCK = 100;

export function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
    // Fields 14 and 15 of /proc/<pid>/stat are index 11 and 12 after the command.
    return { utime: Number(f[11]), stime: Number(f[12]), threads: Number(f[17]) };
  } catch {
    return null;
  }
}
export function pssKb(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const m = s.match(/^Pss:\s+(\d+) kB/m);
    const r = s.match(/^Rss:\s+(\d+) kB/m);
    return { pss: m ? Number(m[1]) : null, rss: r ? Number(r[1]) : null };
  } catch {
    return { pss: null, rss: null };
  }
}
export function hostCpu() {
  const line = fs.readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = line[3] + (line[4] || 0);
  const total = line.reduce((a, b) => a + b, 0);
  return { idle, total };
}

/** CPU ms per thread name of one process (the main thread is "main"; threads of one name are summed). */
export function threadCpuMs(pid) {
  const out = {};
  try {
    for (const t of fs.readdirSync(`/proc/${pid}/task`)) {
      try {
        const st = fs.readFileSync(`/proc/${pid}/task/${t}/stat`, "utf8");
        const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
        const name = t === String(pid) ? "main" : fs.readFileSync(`/proc/${pid}/task/${t}/comm`, "utf8").trim().replace(/\d+$/, "");
        out[name] = (out[name] ?? 0) + ((Number(f[11]) + Number(f[12])) * 1000) / CLK_TCK;
      } catch {
        /* thread gone */
      }
    }
  } catch {
    /* process gone */
  }
  return out;
}

export function cpuMs(pid) {
  const s = procStat(pid);
  return s ? { user: (s.utime * 1000) / CLK_TCK, sys: (s.stime * 1000) / CLK_TCK } : null;
}

export function treeCpuMs(rootPid) {
  let user = 0;
  let sys = 0;
  for (const p of processTree(rootPid)) {
    const c = cpuMs(p);
    if (c) {
      user += c.user;
      sys += c.sys;
    }
  }
  return { user, sys };
}

/** Samples once a second until stopped. `excludePids` are counted as "ours" when computing hostOtherPct. */
export class Sampler {
  constructor({ rendererPid, browserPid, t0, ownPids = () => [] }) {
    this.rendererPid = rendererPid;
    this.browserPid = browserPid;
    this.t0 = t0;
    this.ownPids = ownPids;
    this.samples = [];
    this.timer = null;
    this.prevHost = hostCpu();
    this.prevOwn = this.ownCpu();
  }
  ownCpu() {
    let ms = 0;
    for (const p of new Set([...processTree(this.browserPid), ...this.ownPids()])) {
      const c = cpuMs(p);
      if (c) ms += c.user + c.sys;
    }
    return ms;
  }
  tick() {
    const c = cpuMs(this.rendererPid);
    const m = pssKb(this.rendererPid);
    const host = hostCpu();
    const own = this.ownCpu();
    const dTotal = host.total - this.prevHost.total;
    const dBusy = dTotal - (host.idle - this.prevHost.idle);
    const dOwnTicks = ((own - this.prevOwn) * CLK_TCK) / 1000;
    // Busy CPU on the host that is not ours, in % of one core (dTotal counts all cores' ticks).
    const ncpu = 4;
    const hostOtherPct = dTotal > 0 ? Math.max(0, ((dBusy - dOwnTicks) / dTotal) * 100 * ncpu) : 0;
    this.prevHost = host;
    this.prevOwn = own;
    const tree = treeCpuMs(this.browserPid);
    this.samples.push({
      t: Date.now() - this.t0,
      cpuUserMs: c?.user,
      cpuSysMs: c?.sys,
      pssKb: m.pss,
      rssKb: m.rss,
      browserCpuMs: Math.round(tree.user + tree.sys),
      threads: threadCpuMs(this.rendererPid),
      hostOtherPct: Math.round(hostOtherPct * 10) / 10,
    });
  }
  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
  }
  stop() {
    clearInterval(this.timer);
    this.tick();
    return this.samples;
  }
}
