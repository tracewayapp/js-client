// The in-page measurement probe (03-MEASUREMENT.md §3.1). Installed with context.addInitScript in every variant,
// including off, so its cost cancels out. Keeps everything in window.__fmProbe. It never calls console, fetch,
// XMLHttpRequest or history (the SDK patches those), and it takes its own references to the browser functions it
// uses before any page script runs.
(() => {
  if (window.__fmProbe) return;
  const now = performance.now.bind(performance);
  const raf = window.requestAnimationFrame.bind(window);
  const P = {
    version: 1,
    timeOrigin: performance.timeOrigin,
    frames: [], // intervals between rAF callbacks, in microseconds
    frameT: [], // performance.now() (ms) of the callback that ends each interval
    hidden: [], // [state, performance.now()] at every visibility change
    longTasks: [],
    loafs: [],
    events: [],
    firstInput: null,
    vitals: { fcp: null, fp: null, lcp: null, lcpSize: null, cls: 0, ttfb: null },
    navigation: null,
    resources: [],
    resourceCount: 0,
    errors: 0,
  };
  window.__fmProbe = P;
  window.__fm = window.__fm || [];

  let last = 0;
  const loop = (t) => {
    if (last) {
      P.frames.push(Math.round((t - last) * 1000));
      P.frameT.push(Math.round(t));
    }
    last = t;
    raf(loop);
  };
  raf(loop);
  document.addEventListener(
    "visibilitychange",
    () => {
      P.hidden.push([document.visibilityState, Math.round(now())]);
      // The interval across a hidden span is not a frame.
      last = 0;
    },
    true,
  );

  const observe = (type, fn, extra) => {
    try {
      const po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          try {
            fn(e);
          } catch (_) {
            P.errors += 1;
          }
        }
      });
      po.observe(Object.assign({ type, buffered: true }, extra || {}));
    } catch (_) {
      P.errors += 1;
    }
  };
  const r = (x) => Math.round(x * 10) / 10;

  observe("longtask", (e) => P.longTasks.push({ start: r(e.startTime), dur: r(e.duration), name: e.name }));
  observe("long-animation-frame", (e) =>
    P.loafs.push({
      start: r(e.startTime),
      dur: r(e.duration),
      blocking: r(e.blockingDuration || 0),
      render: r(e.renderStart || 0),
      style: r(e.styleAndLayoutStart || 0),
      scripts: (e.scripts || []).slice(0, 8).map((s) => ({
        src: s.sourceURL,
        fn: s.sourceFunctionName,
        pos: s.sourceCharPosition,
        dur: r(s.duration),
        invoker: s.invoker,
        type: s.invokerType,
      })),
    }),
  );
  observe(
    "event",
    (e) =>
      P.events.push({
        name: e.name,
        start: r(e.startTime),
        dur: e.duration,
        id: e.interactionId || 0,
        ps: r(e.processingStart),
        pe: r(e.processingEnd),
      }),
    { durationThreshold: 16 },
  );
  observe("first-input", (e) => {
    P.firstInput = { name: e.name, start: r(e.startTime), delay: r(e.processingStart - e.startTime), dur: e.duration };
  });
  observe("paint", (e) => {
    if (e.name === "first-contentful-paint") P.vitals.fcp = r(e.startTime);
    if (e.name === "first-paint") P.vitals.fp = r(e.startTime);
  });
  observe("largest-contentful-paint", (e) => {
    P.vitals.lcp = r(e.startTime);
    P.vitals.lcpSize = e.size;
  });
  observe("layout-shift", (e) => {
    if (!e.hadRecentInput) P.vitals.cls = Math.round((P.vitals.cls + e.value) * 10000) / 10000;
  });
  observe("navigation", (e) => {
    P.vitals.ttfb = r(e.responseStart);
    P.navigation = {
      type: e.type,
      responseStart: r(e.responseStart),
      domInteractive: r(e.domInteractive),
      domContentLoaded: r(e.domContentLoadedEventEnd),
      load: r(e.loadEventEnd),
      transferSize: e.transferSize,
    };
  });
  observe("resource", (e) => {
    P.resourceCount += 1;
    // Images are many; keep scripts, styles, fetches and the first 400 others in full.
    if (e.initiatorType === "img" && P.resources.length > 400) return;
    P.resources.push([e.name, e.initiatorType, r(e.startTime), r(e.duration), e.transferSize, e.encodedBodySize, e.decodedBodySize]);
  });
})();
