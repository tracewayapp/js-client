// The journey and fixture hashes every run.json carries, computed as the shared tools compute them
// (tools/lib/hashes.mjs), from the copy of the shared files this harness uses (lib/util.mjs).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FIXTURES_LOCK, SHARED_DIR } from "./util.mjs";

/** "sha256:<hex>" of a journey.json. */
export function journeyHash(file = path.join(SHARED_DIR, "journey.json")) {
  return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
}

/** "sha256:<lock hash>" of a fixtures.lock.json (the hash over every fixture file's sha256). */
export function fixturesHash(lockFile = FIXTURES_LOCK) {
  return `sha256:${JSON.parse(fs.readFileSync(lockFile, "utf8")).hash}`;
}
