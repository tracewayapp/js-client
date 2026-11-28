#!/usr/bin/env node
// Static server for the Fieldmart web builds on 127.0.0.1:18210 (01-PLAN.md §4.3).
//
//   node fieldtest/harness/serve.mjs --dist off|sdk [--port 18210]
//
// Serves fieldtest/app/dist-<name>/ with precompressed brotli and gzip (made once, next to each file, the first
// time a dist is served), long cache headers for the hashed files under /assets/, `no-cache` for the HTML, and the
// single-page fallback to index.html for paths without a file extension. The active build can be switched without
// a restart: POST /__fm/dist?name=off|sdk. GET /__fm/health reports it. Anything else that is not a file (a
// port prober's GET /, for instance) gets index.html or a 404, nothing more.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(here, "../app");
export const DEFAULT_PORT = 18210;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt"]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (!p.endsWith(".gz") && !p.endsWith(".br")) out.push(p);
  }
  return out;
}

/** Loads every file of a dist into memory with its gzip and brotli forms (written next to it once). */
export function loadDist(name) {
  const root = path.join(APP_DIR, `dist-${name}`);
  if (!fs.existsSync(path.join(root, "index.html"))) throw new Error(`no build at ${root}; run npm run build:${name}`);
  const files = new Map();
  for (const file of walk(root)) {
    const rel = "/" + path.relative(root, file).split(path.sep).join("/");
    const ext = path.extname(file);
    const raw = fs.readFileSync(file);
    const entry = { raw, type: TYPES[ext] ?? "application/octet-stream", ext, gz: null, br: null, mtime: fs.statSync(file).mtimeMs };
    if (COMPRESSIBLE.has(ext) && raw.length > 256) {
      for (const [kind, suffix, make] of [
        ["gz", ".gz", () => zlib.gzipSync(raw, { level: 9 })],
        ["br", ".br", () => zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })],
      ]) {
        const p = file + suffix;
        let buf = null;
        if (fs.existsSync(p) && fs.statSync(p).mtimeMs >= entry.mtime) buf = fs.readFileSync(p);
        else {
          buf = make();
          fs.writeFileSync(p, buf);
        }
        entry[kind] = buf;
      }
    }
    files.set(rel, entry);
  }
  return { name, root, files };
}

/** Raw, gzip and brotli size of each chunk of a dist (M-SIZE-1). */
export function sizesOf(name) {
  const d = loadDist(name);
  const rows = [];
  for (const [rel, e] of d.files) {
    if (rel.endsWith(".map")) continue;
    rows.push({ file: rel, raw: e.raw.length, gzip: e.gz?.length ?? e.raw.length, brotli: e.br?.length ?? e.raw.length });
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file));
}

export function startServer({ dist = "sdk", port = DEFAULT_PORT, host = "127.0.0.1", log = () => {} } = {}) {
  const dists = new Map();
  const get = (name) => {
    if (!dists.has(name)) dists.set(name, loadDist(name));
    return dists.get(name);
  };
  let active = get(dist);
  const counts = { requests: 0, bytes: 0 };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__fm/health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, dist: active.name, root: active.root, ...counts }));
      return;
    }
    if (url.pathname === "/__fm/dist" && req.method === "POST") {
      const name = url.searchParams.get("name");
      try {
        if (name !== "off" && name !== "sdk") throw new Error("name must be off or sdk");
        active = get(name);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, dist: active.name }));
      } catch (e) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end(String(e.message ?? e));
      }
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    let rel = decodeURIComponent(url.pathname);
    let entry = active.files.get(rel);
    if (!entry && (rel === "/" || !path.extname(rel))) {
      rel = "/index.html";
      entry = active.files.get(rel);
    }
    if (!entry) {
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end("not found");
      return;
    }
    const accept = String(req.headers["accept-encoding"] ?? "");
    let body = entry.raw;
    let encoding = null;
    if (entry.br && /\bbr\b/.test(accept)) {
      body = entry.br;
      encoding = "br";
    } else if (entry.gz && /\bgzip\b/.test(accept)) {
      body = entry.gz;
      encoding = "gzip";
    }
    const headers = {
      "content-type": entry.type,
      "content-length": body.length,
      "cache-control": rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
    };
    if (entry.gz || entry.br) headers.vary = "Accept-Encoding";
    if (encoding) headers["content-encoding"] = encoding;
    res.writeHead(200, headers);
    counts.requests += 1;
    counts.bytes += body.length;
    if (req.method === "HEAD") res.end();
    else res.end(body);
    log(`${req.method} ${url.pathname} ${encoding ?? "identity"} ${body.length}`);
  });
  server.keepAliveTimeout = 5000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      resolve({
        server,
        url: `http://${host}:${port}`,
        setDist: (name) => {
          active = get(name);
        },
        get dist() {
          return active.name;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** True if a Fieldmart server answers on the port; then switches it to `dist`. */
export async function ensureDist(dist, port = DEFAULT_PORT) {
  try {
    const health = await fetch(`http://127.0.0.1:${port}/__fm/health`, { signal: AbortSignal.timeout(1500) });
    if (!health.ok) return false;
    const r = await fetch(`http://127.0.0.1:${port}/__fm/dist?name=${dist}`, { method: "POST", signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k, d) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : d;
  };
  if (args.includes("--sizes")) {
    for (const name of ["off", "sdk"]) console.log(JSON.stringify({ dist: name, chunks: sizesOf(name) }, null, 2));
    process.exit(0);
  }
  const dist = opt("--dist", "sdk");
  const port = Number(opt("--port", DEFAULT_PORT));
  const verbose = args.includes("--verbose");
  const s = await startServer({ dist, port, log: verbose ? (l) => console.log(l) : undefined });
  console.log(`serving dist-${dist} on ${s.url}`);
  const stop = () => s.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
