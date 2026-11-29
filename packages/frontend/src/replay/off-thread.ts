/**
 * The replay's own work that the browser lets a Worker do, so it leaves the page's main thread: picture copies
 * (`OffscreenCanvas`) and segment compression (`CompressionStream`). The Worker is the SDK's own, made from inline
 * source, and started on first use. Where it cannot run (no Worker, no `OffscreenCanvas` or `CompressionStream`, a
 * Content-Security-Policy without `blob:` workers, a Worker that fails), every call says so and the caller does the
 * work on the main thread as before. rrweb is not involved: it records on the main thread as it always does.
 */

/** The Worker's source. It must stay plain ES2017 without imports: it runs from a blob: URL. */
const SOURCE = `
async function picture(m) {
  let width = m.width, height = m.height, alpha;
  for (let attempt = 0; attempt < 2; ) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(m.bitmap, 0, 0, width, height);
    if (alpha === undefined) {
      alpha = false;
      const pixels = context.getImageData(0, 0, width, height).data;
      for (let i = 3; i < pixels.length && !alpha; i += 4) alpha = pixels[i] < 255;
      const scale = m.maxPngSide / Math.max(width, height);
      if (alpha && scale < 1) {
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        continue;
      }
    }
    const blob = await canvas.convertToBlob({ type: alpha ? "image/png" : "image/jpeg", quality: m.quality });
    if (blob.size <= m.maxBytes) return new FileReaderSync().readAsDataURL(blob);
    width = Math.ceil(width / 2);
    height = Math.ceil(height / 2);
    attempt++;
  }
  return "";
}
onmessage = async (event) => {
  const m = event.data;
  try {
    if (m.op === "gzip") {
      const body = await new Response(new Blob([m.text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
      postMessage({ id: m.id, body }, [body]);
    } else {
      const url = await picture(m);
      m.bitmap.close();
      postMessage({ id: m.id, url });
    }
  } catch (error) {
    if (m.bitmap) m.bitmap.close();
    postMessage({ id: m.id, failed: true, tainted: !!error && error.name === "SecurityError" });
  }
};`;

interface Reply {
  id?: number;
  /** A picture copy: a data URL, or "" when it cannot be made small enough. */
  url?: string;
  /** Gzipped bytes. */
  body?: ArrayBuffer;
  failed?: boolean;
  /** The picture may not be read: it is of another origin that did not allow CORS. */
  tainted?: boolean;
}

/** What a picture copy made off the main thread came to. */
export type PictureCopy = { url: string } | { tainted: true } | { failed: true };

export interface OffThread {
  /** Whether copies can be made off the main thread at all (Worker, `OffscreenCanvas`, `createImageBitmap`). */
  pictures(): boolean;
  /** A copy of `image` at `width` × `height`, made in the Worker: as `ImageInliner.encode` makes it on the page. */
  picture(image: HTMLImageElement, width: number, height: number, limits: PictureLimits): Promise<PictureCopy>;
  /** `text` gzipped in the Worker, or null when this browser cannot: compress it on the main thread then. */
  gzip(text: string): Promise<Uint8Array | null>;
}

export interface PictureLimits {
  maxPngSide: number;
  maxBytes: number;
  quality: number;
}

/** How long the Worker has to answer one call. */
const REPLY_TIMEOUT_MS = 10_000;

let worker: Worker | null | undefined;
let workerUrl: string | null = null;
let nextId = 0;
const pending = new Map<number, (reply: Reply) => void>();

function stop(): void {
  try {
    worker?.terminate();
    if (workerUrl) URL.revokeObjectURL(workerUrl);
  } catch {
    // Nothing more to release.
  }
  worker = null;
  workerUrl = null;
  for (const done of pending.values()) done({ failed: true });
  pending.clear();
}

/** The Worker, started on first use; null for good once it could not start or failed. */
function current(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  try {
    if (typeof Worker !== "function" || typeof Blob !== "function" || typeof URL?.createObjectURL !== "function")
      return null;
    workerUrl = URL.createObjectURL(new Blob([SOURCE], { type: "text/javascript" }));
    const started = new Worker(workerUrl);
    started.onmessage = (event: MessageEvent<Reply>) => {
      const done = pending.get(event.data?.id ?? -1);
      if (!done) return;
      pending.delete(event.data.id!);
      done(event.data);
    };
    // A policy that blocks blob: workers, or a Worker that dies: the main thread takes the work back.
    started.onerror = () => stop();
    worker = started;
  } catch {
    stop();
  }
  return worker;
}

function call(message: Record<string, unknown>, transfer: Transferable[]): Promise<Reply> {
  const target = current();
  if (!target) return Promise.resolve({ failed: true });
  return new Promise((resolve) => {
    const id = ++nextId;
    // A Worker that died without an error event never answers: the main thread takes the work back.
    const timer = setTimeout(stop, REPLY_TIMEOUT_MS);
    const done = (reply: Reply): void => {
      clearTimeout(timer);
      resolve(reply);
    };
    pending.set(id, done);
    try {
      target.postMessage({ ...message, id }, transfer);
    } catch {
      pending.delete(id);
      done({ failed: true });
    }
  });
}

/** `data` gzipped by the browser's own `CompressionStream`; rejects where there is none. */
export async function gzipStream(data: string | Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await new Response(
      new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
}

export const offThread: OffThread = {
  pictures: () =>
    typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function" && current() !== null,

  async picture(image, width, height, limits) {
    let bitmap: ImageBitmap;
    try {
      // Scaled while it is made, so a large picture is never held or sent at full size.
      bitmap = await createImageBitmap(image, { resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
    } catch {
      return { failed: true };
    }
    const reply = await call({ op: "picture", bitmap, width, height, ...limits }, [bitmap]);
    if (typeof reply.url === "string") return { url: reply.url };
    return reply.tainted ? { tainted: true } : { failed: true };
  },

  async gzip(text) {
    if (typeof CompressionStream !== "function") return null;
    const reply = await call({ op: "gzip", text }, []);
    return reply.body ? new Uint8Array(reply.body) : null;
  },
};

/** For tests: forget the Worker, so the next call starts a new one. */
export function resetOffThread(): void {
  stop();
  worker = undefined;
}
