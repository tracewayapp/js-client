#!/usr/bin/env node
// Proof that the off build has no trace of the SDK (02-APP-SPEC.md §1.5, AGENT-2 step 1):
// every file of fieldtest/app/dist-off (JavaScript, CSS, HTML and source maps, uncompressed) is searched for
// "traceway", "rrweb" and "opentelemetry", case-insensitive. The only hits allowed would be the app's own
// launch-setting names, and there are none. The same search over dist-sdk shows the search does find the SDK.
//
//   node fieldtest/harness/check-off.mjs [--out <file.json>]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { FIELDTEST_DIR, parseArgs, writeJson } from "./lib/util.mjs";

const args = parseArgs(process.argv.slice(2), { defaults: {}, flags: [] });
const PATTERN = /traceway|rrweb|opentelemetry/gi;

function scan(dist) {
  const root = path.join(FIELDTEST_DIR, "app", dist);
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!/\.(gz|br)$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  const hits = {};
  let total = 0;
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    const m = text.match(PATTERN);
    if (m) {
      const counts = {};
      for (const x of m) counts[x.toLowerCase()] = (counts[x.toLowerCase()] ?? 0) + 1;
      hits[path.relative(root, f)] = counts;
      total += m.length;
    }
  }
  const index = fs.readFileSync(path.join(root, "index.html"));
  return { dist, files: files.length, filesSearched: files.map((f) => path.relative(root, f)), totalHits: total, hits, indexSha256: crypto.createHash("sha256").update(index).digest("hex") };
}

const off = scan("dist-off");
const sdk = scan("dist-sdk");
const result = {
  at: new Date().toISOString(),
  pattern: String(PATTERN),
  off,
  sdkForComparison: { dist: sdk.dist, files: sdk.files, totalHits: sdk.totalHits, filesWithHits: Object.keys(sdk.hits).length },
  verdict: off.totalHits === 0 && sdk.totalHits > 0 ? "pass: dist-off has no SDK strings; the same search finds them in dist-sdk" : "FAIL",
};
if (args.out) writeJson(args.out, result);
console.log(JSON.stringify({ verdict: result.verdict, offFiles: off.files, offHits: off.totalHits, sdkHits: sdk.totalHits }, null, 2));
process.exitCode = result.verdict.startsWith("pass") ? 0 : 1;
