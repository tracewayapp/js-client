// Per-run metric values (03-MEASUREMENT.md §2.1) from the sampler, the probe, CDP and the ledger.
import { median, percentile, round } from "./util.mjs";

const FRAME_MS = 1000 / 60;

/**
 * Frame intervals in ms inside the scenario window [t0Perf, endPerf] (performance.now() of the page). The probe
 * restarts its interval at every visibility change, so no interval spans a hidden period.
 */
export function frameIntervals(probe, t0Perf, endPerf) {
  const f = probe?.frames ?? [];
  const t = probe?.frameT ?? [];
  const out = [];
  for (let i = 0; i < f.length; i++) if (t[i] >= t0Perf && t[i] <= endPerf) out.push(f[i] / 1000);
  return out;
}

export function frameMetrics(intervals) {
  if (!intervals.length) return {};
  const s = [...intervals].sort((a, b) => a - b);
  const slow = intervals.filter((x) => x > 1.5 * FRAME_MS).length;
  return {
    "M-FR-1": { p50: round(percentile(s, 0.5), 2), p90: round(percentile(s, 0.9), 2), p95: round(percentile(s, 0.95), 2), p99: round(percentile(s, 0.99), 2), n: s.length },
    "M-FR-2": round((slow / intervals.length) * 100, 2),
    "M-FR-3": intervals.filter((x) => x >= 700).length,
    "M-FR-4": round(s[s.length - 1], 1),
  };
}

/** Interactions from Event Timing: one duration per interactionId (the longest entry). */
export function responsiveness(probe, t0Perf, endPerf) {
  const byId = new Map();
  for (const e of probe?.events ?? []) {
    if (!e.id || e.start < t0Perf || e.start > endPerf) continue;
    byId.set(e.id, Math.max(byId.get(e.id) ?? 0, e.dur));
  }
  const d = [...byId.values()].sort((a, b) => a - b);
  const lt = (probe?.longTasks ?? []).filter((x) => x.start >= t0Perf && x.start <= endPerf);
  return {
    "M-RSP-1": d.length ? { p75: round(percentile(d, 0.75), 1), p95: round(percentile(d, 0.95), 1), n: d.length } : { n: 0 },
    "M-RSP-2": {
      count: lt.length,
      totalMs: round(lt.reduce((a, x) => a + x.dur, 0), 1),
      tbtMs: round(lt.reduce((a, x) => a + Math.max(0, x.dur - 50), 0), 1),
      longestMs: round(lt.reduce((a, x) => Math.max(a, x.dur), 0), 1),
    },
  };
}

export function cdpMetric(list, name) {
  return list?.find((m) => m.name === name)?.value ?? null;
}

export function computeMetrics({ samples, threadsT0, threadsEnd, cpuT0, cpuEnd, treeT0, treeEnd, durationMs, perfT0, perfEnd, heap, probe, t0Perf, endPerf, ledger }) {
  const m = {};
  if (cpuT0 && cpuEnd) {
    const cpuS = (cpuEnd.user + cpuEnd.sys - cpuT0.user - cpuT0.sys) / 1000;
    m["M-CPU-1"] = round(cpuS, 2);
    m["M-CPU-2"] = round((cpuS / (durationMs / 1000)) * 100, 2);
  }
  if (threadsT0 && threadsEnd) {
    // Renderer CPU per thread over the scenario, in CPU-seconds. Under CDP CPU throttling the main thread and the
    // CPUThrottlingThread include the throttler's own spinning (see summary.md).
    m.cpuByThread = Object.fromEntries(
      Object.entries(threadsEnd)
        .map(([k, v]) => [k, round((v - (threadsT0[k] ?? 0)) / 1000, 2)])
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1]),
    );
  }
  if (treeT0 && treeEnd) m["M-CPU-1-all"] = round((treeEnd.user + treeEnd.sys - treeT0.user - treeT0.sys) / 1000, 2);
  const task = (l) => cdpMetric(l, "TaskDuration");
  if (perfT0 && perfEnd) {
    m["M-CPU-3"] = round(task(perfEnd) - task(perfT0), 2);
    m["M-CPU-3-breakdown"] = Object.fromEntries(
      ["ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "TaskDuration"].map((k) => [k, round(cdpMetric(perfEnd, k) - cdpMetric(perfT0, k), 2)]),
    );
    m.nodes = cdpMetric(perfEnd, "Nodes");
    m.jsEventListeners = cdpMetric(perfEnd, "JSEventListeners");
  }
  const pss = samples.filter((s) => s.pssKb != null);
  if (pss.length) {
    const lastT = pss[pss.length - 1].t;
    const tail = pss.filter((s) => s.t >= lastT - 20000).map((s) => s.pssKb / 1024);
    m["M-MEM-1"] = round(median(tail), 1);
    m["M-MEM-2"] = round(Math.max(...pss.map((s) => s.pssKb / 1024)), 1);
  }
  if (heap) m["M-MEM-3"] = round(heap.usedSize / 1048576, 1);
  Object.assign(m, frameMetrics(frameIntervals(probe, t0Perf, endPerf)));
  Object.assign(m, responsiveness(probe, t0Perf, endPerf));
  if (ledger) {
    const byRoute = {};
    const count = {};
    let total = 0;
    for (const l of ledger) {
      if (!l.path) continue; // marks (run-start, faults) are not requests
      const route = l.path;
      const bytes = l.wireBytes ?? 0;
      byRoute[route] = (byRoute[route] ?? 0) + bytes;
      count[route] = (count[route] ?? 0) + 1;
      total += bytes;
    }
    m["M-NET-1"] = {
      totalKb: round(total / 1024, 1),
      perMinKb: round(total / 1024 / (durationMs / 60000), 1),
      byRoute: Object.fromEntries(Object.entries(byRoute).map(([k, v]) => [k, round(v / 1024, 1)])),
    };
    m["M-NET-2"] = count;
  }
  const hostOther = samples.map((s) => s.hostOtherPct).filter((x) => x != null);
  if (hostOther.length) m.hostOtherPctMean = round(hostOther.reduce((a, b) => a + b, 0) / hostOther.length, 1);
  return m;
}
