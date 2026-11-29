// The harness side of the shared gateway on 127.0.0.1:18190 (01-PLAN.md §4.2). The control routes and the ledger
// format are Agent 1's; this adapter is the only place that knows them.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const base = () => (process.env.FM_GATEWAY ?? "http://127.0.0.1:18190").replace(/\/+$/, "");

async function call(method, path, body, timeoutMs = 10000) {
  const r = await fetch(`${base()}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const gateway = {
  /** Tells the gateway which run the following SDK traffic belongs to (tools/gateway/gateway.mjs /ctl/run). */
  setRun: (runId) => call("POST", "/ctl/run", { runId }),
  /** Fault injection (S7): mode none, refuse, 503 or latency, for `seconds`. */
  fault: (mode, seconds) => call("POST", "/ctl/fault", { mode, seconds }),
  /** The ledger lines of a run. */
  ledger: (runId) => call("GET", `/ctl/ledger?run=${encodeURIComponent(runId)}`),
  /** Returns once no SDK request of the run arrived for `ms`, or after `timeout`. */
  quiet: (runId, ms = 5000, timeout = 60000) => call("GET", `/ctl/quiet?run=${encodeURIComponent(runId)}&ms=${ms}&timeout=${timeout}`, null, timeout + 10000),
};

/** Pids listening on the given local ports (backend, gateway, static server), for hostOtherPct. */
export function listenerPids(ports) {
  const pids = new Set();
  try {
    const out = execFileSync("ss", ["-ltnpH"], { encoding: "utf8" });
    for (const line of out.split("\n")) {
      const m = line.match(/127\.0\.0\.1:(\d+)|\[::1?\]:(\d+)|\*:(\d+)/);
      const port = Number(m?.[1] ?? m?.[2] ?? m?.[3]);
      if (!ports.includes(port)) continue;
      for (const p of line.matchAll(/pid=(\d+)/g)) pids.add(Number(p[1]));
    }
  } catch {
    /* ss missing */
  }
  return [...pids].filter((p) => fs.existsSync(`/proc/${p}`));
}
