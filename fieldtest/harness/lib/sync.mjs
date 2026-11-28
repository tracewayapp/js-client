// The sync flash of the shared renderer (tools/replay-render/sync.mjs), so a CI runner without the tooling records
// the same flash: the page shows magenta, then turns green in one frame and reports the device-clock time of that
// change (syncEpochMs). The renderer finds the last magenta frame in the video and places every frame on the clock.

/** Shows magenta for `holdMs`, switches to green, returns the device-clock time of the switch. */
export async function flashSync(page, { holdMs = 800 } = {}) {
  await page.setContent('<!doctype html><html><body style="margin:0;height:100vh;background:#ff00ff"></body></html>');
  await page.waitForTimeout(holdMs);
  const syncEpochMs = await page.evaluate(
    () =>
      new Promise((resolve) => {
        document.body.style.background = "#00ff00";
        requestAnimationFrame(() => resolve(Date.now()));
      }),
  );
  await page.waitForTimeout(300);
  return { syncEpochMs };
}
