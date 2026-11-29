#!/usr/bin/env node
// The demo app's backend during an end-to-end run: `GET /status/<code>` answers with that status, as httpbin
// does, so the run needs no service outside the machine. Every request is appended to the log file given as the
// second argument, with its headers, which is how the run checks that `traceparent` was sent.
import fs from "node:fs";
import http from "node:http";

const port = Number(process.argv[2] ?? 18390);
const logFile = process.argv[3];

http
  .createServer((request, response) => {
    const status = Number(/^\/status\/(\d{3})/.exec(request.url ?? "")?.[1] ?? 404);
    if (logFile)
      fs.appendFileSync(
        logFile,
        JSON.stringify({ at: Date.now(), method: request.method, url: request.url, headers: request.headers }) + "\n",
      );
    const body = JSON.stringify({ status });
    response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    response.end(body);
  })
  .listen(port, "0.0.0.0", () => console.log(`fixture server on :${port}`));
