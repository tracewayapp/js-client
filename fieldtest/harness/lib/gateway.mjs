// The harness side of the shared gateway on 127.0.0.1:18190 (01-PLAN.md §4.2). The control routes and the ledger
// format are Agent 1's; this adapter is the only place that knows them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GATEWAY_TOOLS } from "./util.mjs";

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

/** Prepare safe input before the shared exporter writes its first result file. */
export function exportResults(ledgerDir, runId, outDir, evidence) {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), "fm-ledger-"));
  try {
    for (const suffix of [".jsonl", ".forward.jsonl", ".fx.jsonl"]) {
      const file = path.join(ledgerDir, runId + suffix);
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      const safe = lines.map((line, index) => {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          // A SyntaxError can quote the original request headers.
          throw new Error("Invalid " + path.basename(file) + " at row " + (index + 1));
        }
        for (const key of Object.keys(row.headers ?? {})) {
          if (key.toLowerCase() === "authorization") delete row.headers[key];
        }
        if (suffix !== ".fx.jsonl" && row.body) row.body = path.relative(staged, path.join(ledgerDir, row.body));
        return JSON.stringify(row) + "\n";
      });
      fs.writeFileSync(path.join(staged, "export" + suffix), safe.join(""));
    }
    const args = [path.join(GATEWAY_TOOLS, "ledger.mjs"), "export", "--ledger", staged, "--run", "export", "--to", outDir];
    if (!evidence) args.push("--no-bodies");
    execFileSync(process.execPath, args, { stdio: "pipe", timeout: 120000 });
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}
