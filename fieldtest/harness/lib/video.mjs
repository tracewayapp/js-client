import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Only advertise an MP4 once conversion has completed. WebM remains usable on its own. */
export function encodeScreen(file, log, execute = execFileSync) {
  const dir = path.dirname(file);
  const staged = fs.mkdtempSync(path.join(dir, ".encode-"));
  const mp4 = path.join(staged, "screen.mp4");
  try {
    execute("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-c:v", "libx264", "-crf", "23", "-maxrate", "2M", "-bufsize", "4M", "-pix_fmt", "yuv420p", "-r", "25", "-movflags", "+faststart", mp4], { stdio: "inherit", timeout: 600000 });
    if (!fs.statSync(mp4).size) throw new Error("empty video");
    fs.renameSync(mp4, path.join(dir, "screen.mp4"));
    return "screen.mp4";
  } catch (e) {
    log("ffmpeg failed: " + e.message);
    return path.basename(file);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}
