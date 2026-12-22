import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { encodeScreen } from "../lib/video.mjs";

function screen(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-screen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "screen.webm");
  fs.writeFileSync(file, "original");
  return { file, dir };
}

test("successful video conversion selects the MP4 and keeps the recording", (t) => {
  const { dir, file } = screen(t);
  const name = encodeScreen(file, assert.fail, (command, args) => {
    assert.equal(command, "ffmpeg");
    assert.equal(args[args.indexOf("-i") + 1], file);
    fs.writeFileSync(args.at(-1), "encoded");
  });
  assert.equal(name, "screen.mp4");
  assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "encoded");
  assert.equal(fs.readFileSync(file, "utf8"), "original");
});

for (const outcome of ["missing", "partial", "empty"]) {
  test("video metadata points to WebM when MP4 conversion is " + outcome, (t) => {
    const { dir, file } = screen(t);
    const messages = [];
    const name = encodeScreen(file, (message) => messages.push(message), (_, args) => {
      if (outcome === "missing") throw new Error("ENOENT");
      if (outcome === "empty") return fs.writeFileSync(args.at(-1), "");
      fs.writeFileSync(args.at(-1), "partial");
      throw new Error("failed");
    });
    assert.equal(name, "screen.webm");
    assert.deepEqual(fs.readdirSync(dir), [name]);
    assert.equal(messages.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "original");
  });
}
