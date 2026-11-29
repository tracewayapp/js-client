/**
 * Markers for the harness (02-APP-SPEC.md §7). They go to `window.__fm`, never to the console: the SDK records
 * the console, and the off build must not differ from the SDK build in what it logs.
 */
declare global {
  interface Window {
    __fm?: string[];
  }
}

export function marker(line: string): void {
  (window.__fm ??= []).push(line);
}

let readyDone = false;
/** `FM_READY <epochMs>`: after the first frame with the app's content has been presented. */
export function markReadyAfterFirstFrame(): void {
  if (readyDone) return;
  readyDone = true;
  requestAnimationFrame(() => {
    // A message posted from the frame callback runs after that frame is painted.
    const ch = new MessageChannel();
    ch.port1.onmessage = () => marker(`FM_READY ${Date.now()}`);
    ch.port2.postMessage(0);
  });
}

/** `FM_FULLY <epochMs>`: the hero and the first eight grid images are decoded. */
const fully = { hero: false, grid: new Set<number>(), done: false };
function checkFully(): void {
  if (fully.done || !fully.hero || fully.grid.size < 8) return;
  fully.done = true;
  marker(`FM_FULLY ${Date.now()}`);
}
export function heroDecoded(): void {
  fully.hero = true;
  checkFully();
}
export function gridImageDecoded(index: number): void {
  if (index >= 8 || fully.done) return;
  fully.grid.add(index);
  checkFully();
}

/** Calls `done` once the image is loaded and decoded (or failed: a broken image still counts as drawn). */
export function onDecoded(img: HTMLImageElement | null, done: () => void): void {
  if (!img) return;
  const finish = () => {
    img.decode().then(done, done);
  };
  if (img.complete) finish();
  else {
    img.addEventListener("load", finish, { once: true });
    img.addEventListener("error", () => done(), { once: true });
  }
}
