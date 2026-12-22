// Fails when a built browser bundle grows past its gzipped budget. Run after `npm run build`.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const budgets = [
  // The IIFE inlines rrweb (~60 KB gzipped); ESM consumers load it lazily, only when replay is on.
  { file: "packages/frontend/dist/traceway.iife.global.js", maxKb: 145 },
  // Includes the long task and route timing instrumentations,
  // the metrics recorder, sequence listeners with per-tab navigation recovery, reading route templates from
  // the app's router, the web vitals instrumentation with its stable element selector (the Browser SIG one it
  // replaces was a dependency, outside this file), `log()`, the replay's traceway-mask / traceway-blank selectors and
  // the masking of what rrweb misses inside them, the screen keys with `recordNavigation`, `tracer()`, and the
  // `replay.images` policy with its image inliner, which loads pictures of other origins once more with CORS, and the
  // Worker (inline source) that makes picture copies and gzips segments off the main thread. The build strips
  // comments (scripts/strip-comments.mjs). 2 KB of it are the release review's: the transport that gzips logs, spans
  // and metrics (an upload is then a fifth to a twentieth of its size), and the limits on what the SDK costs the page.
  // Bumped from 51 to 52 KB after replay/session/OpAMP hardening fixes (~51.2 KB gzipped).
  { file: "packages/frontend/dist/index.mjs", maxKb: 52 },
  { file: "packages/opamp/dist/index.mjs", maxKb: 6 },
  // The jQuery CDN build carries the whole browser SDK, rrweb included, like the frontend IIFE.
  { file: "packages/jquery/dist/traceway-jquery.iife.global.js", maxKb: 146 },
];

let failed = false;
for (const { file, maxKb } of budgets) {
  const kb = gzipSync(readFileSync(file)).length / 1024;
  const ok = kb <= maxKb;
  failed ||= !ok;
  console.log(`${ok ? "ok  " : "FAIL"} ${file}: ${kb.toFixed(1)} KB gzipped (budget ${maxKb} KB)`);
}

// An app that imports the SDK and uses none of it ships none of it: the browser packages are marked free of side
// effects (`"sideEffects": false`), so a bundler drops them. Checked with the bundler of the repo's own builds.
const { build } = await import("esbuild");
const unused = await build({
  stdin: {
    contents:
      ["core", "opamp", "frontend", "react", "vue", "svelte", "jquery"]
        .map((name) => `import "@tracewayapp/${name}";`)
        .join("\n") + '\nconsole.log("app");',
    resolveDir: process.cwd(),
  },
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  write: false,
  logLevel: "silent",
});
const unusedBytes = unused.outputFiles[0].contents.length;
const dropped = unusedBytes <= 1024;
failed ||= !dropped;
console.log(`${dropped ? "ok  " : "FAIL"} an app that imports every browser package and uses none: ${unusedBytes} bytes (budget 1024)`);
process.exit(failed ? 1 : 0);
