// The app's copy of shared/labels.json is the shared file, byte for byte (the UI texts the checkpoints expect).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// The repo's copy of the shared files (fieldtest/shared, from tools/bin/sync-shared).
const SHARED = process.env.FM_LABELS ?? new URL("../../shared/labels.json", import.meta.url).pathname;

test("src/labels.json equals shared/labels.json", { skip: !fs.existsSync(SHARED) && "no shared copy here" }, () => {
  assert.equal(fs.readFileSync(new URL("../src/labels.json", import.meta.url), "utf8"), fs.readFileSync(SHARED, "utf8"));
});
