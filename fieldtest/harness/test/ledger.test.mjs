import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { exportResults } from "../lib/gateway.mjs";

function dirs(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), "fm-raw-"));
  const out = path.join(raw, "results");
  t.after(() => fs.rmSync(raw, { recursive: true, force: true }));
  return { raw, out };
}

for (const evidence of [true, false]) {
  test("hide authorization on all result ledgers, evidence=" + evidence, (t) => {
    const { raw, out } = dirs(t);
    const files = { "r.jsonl": "ledger.jsonl", "r.forward.jsonl": "ledger.forward.jsonl", "r.fx.jsonl": "fxlog.jsonl" };
    const headers = { Authorization: "Bearer SECRET", aUtHoRiZaTiOn: "SECRET", "content-type": "application/json" };
    const marker = { mark: "begin", run: "r" };
    for (const name in files) {
      const row = { path: "/api/recordings", headers };
      if (name === "r.jsonl") row.body = "bodies/1.bin";
      fs.writeFileSync(path.join(raw, name), [marker, row].map(x => JSON.stringify(x)).join("\n") + "\n");
    }
    fs.mkdirSync(path.join(raw, "bodies"));
    fs.writeFileSync(path.join(raw, "bodies/1.bin"), "payload");
    exportResults(raw, "r", out, evidence);
    for (const [source, dest] of Object.entries(files)) {
      assert.match(fs.readFileSync(path.join(raw, source), "utf8"), /SECRET/);
      const data = fs.readFileSync(path.join(out, dest), "utf8");
      assert.doesNotMatch(data, /secret|authorization/i);
      const [m, item] = data.trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(m, marker);
      assert.deepEqual(item.headers, { "content-type": "application/json" });
      if (source === "r.jsonl") assert.equal(item.body, evidence ? "ledger-bodies/1.bin" : null);
    }
    const body = path.join(out, "ledger-bodies/1.bin");
    assert.equal(fs.existsSync(body), evidence);
    if (evidence) assert.equal(fs.readFileSync(body, "utf8"), "payload");
  });
}

test("a broken secondary ledger cannot put credentials in the error or the result", (t) => {
  const { raw, out } = dirs(t);
  fs.writeFileSync(path.join(raw, "r.jsonl"), '{"headers":{"authorization":"SECRET"}}\n');
  fs.writeFileSync(path.join(raw, "r.forward.jsonl"), 'SECRET unreadable row\n');
  assert.throws(() => exportResults(raw, "r", out, false), e => !String(e).includes("SECRET") && /row 1/.test(e.message));
  assert.equal(fs.existsSync(path.join(out, "ledger.jsonl")), false);
});
