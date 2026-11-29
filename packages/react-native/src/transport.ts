import { gzipSync, strToU8 } from "fflate";

/** How long one upload may take. Without a limit, an upload that never answers would be the last one tried. */
const UPLOAD_TIMEOUT_MS = 30_000;

/**
 * Sends the JSON report to the Traceway backend, gzip-compressed. The
 * `/api/report` ingestion endpoint requires `Content-Encoding: gzip` and
 * rejects uncompressed bodies with HTTP 400. Hermes / JSC / RN don't ship
 * `CompressionStream`, so we use `fflate` — a tiny zero-dependency pure-JS
 * gzip implementation that works everywhere RN runs (including Expo Go).
 *
 * Resolves with the HTTP status of the answer. Rejects when there is none: the network failed, or 30 seconds passed.
 */
export async function sendReport(
  apiUrl: string,
  token: string,
  body: string,
): Promise<number> {
  const compressed = gzipSync(strToU8(body));
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resp = await Promise.race([
      fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          Authorization: `Bearer ${token}`,
        },
        // RN's fetch polyfill accepts Uint8Array at runtime; the TS lib types
        // (which target browser DOM) are stricter about BodyInit, so we route
        // around them with an unknown-cast.
        body: compressed as unknown as BodyInit,
        signal: controller?.signal,
      }),
      // Not only the abort: a fetch that ignores its signal must not hold the queue either.
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Traceway: upload timed out"));
          controller?.abort();
        }, UPLOAD_TIMEOUT_MS);
      }),
    ]);
    return resp.status;
  } finally {
    clearTimeout(timer);
  }
}
