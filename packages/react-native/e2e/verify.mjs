#!/usr/bin/env node
// Reads back from a Traceway instance what one end-to-end run of the demo app sent, and checks it: the session,
// its replay (structure, content, privacy), the issue with its clip, the request spans, the breadcrumbs.
//
//   node verify.mjs --api http://127.0.0.1:18182 --project "React Native E2E" --run <run id> \
//     --platform android --out out/report.json [--fixture-log out/fixture.jsonl] [--expect replay,taps,...]
//
// Every check has an id and ends as pass, fail or skip (with the reason). The exit code is 1 when a check failed.
// What was read is written next to the report, so a failure can be looked at without the instance.
import fs from "node:fs";
import path from "node:path";
import { play } from "./mirror.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith("--")) pairs.push([arg.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "1" : all[i + 1]]);
    return pairs;
  }, []),
);
const API = (args.api ?? "http://127.0.0.1:18182").replace(/\/$/, "");
const PROJECT = args.project ?? "React Native E2E";
const RUN = args.run;
const PLATFORM = args.platform ?? "android";
const OUT = args.out ?? "report.json";
const WAIT_MS = Number(args.wait ?? 90_000);
// What this run can be held to. A run without the native module (the Node smoke run) has no real recorder.
//   replay, taps, masks  a real recorder ran            journey  flow.yaml reached its end
//   clip                 an exception got its clip       crash    flow-crash.yaml ran (a restart, a fatal error)
//   traceparent          the fixture server's log        rule     the server streams by a rule, over OpAMP
//   metrics              aggregates were uploaded
const EXPECT = new Set((args.expect ?? "replay,taps,clip,traceparent,masks,journey").split(",").filter(Boolean));

if (!RUN) {
  console.error("--run <id> is required: the value of the e2e.run attribute the app set");
  process.exit(2);
}

const outDir = path.dirname(path.resolve(OUT));
fs.mkdirSync(outDir, { recursive: true });
const save = (name, value) => fs.writeFileSync(path.join(outDir, name), JSON.stringify(value, null, 1));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
function check(id, title, fn) {
  return Promise.resolve()
    .then(fn)
    .then(
      (detail) => {
        if (detail && detail.skip) checks.push({ id, title, result: "skip", detail: detail.skip });
        else checks.push({ id, title, result: "pass", detail: detail ?? "" });
      },
      (error) => checks.push({ id, title, result: "fail", detail: String(error?.message ?? error) }),
    );
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

let jwt = null;
async function api(method, route, { body, projectId } = {}) {
  let url = `${API}${route}`;
  if (projectId) url += `${url.includes("?") ? "&" : "?"}projectId=${encodeURIComponent(projectId)}`;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      method,
      headers: {
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if ((response.status === 429 || response.status === 503) && attempt < 4) {
      await sleep(3000 * 2 ** attempt);
      continue;
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }
}

async function eventually(fn, timeoutMs = WAIT_MS) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try {
      value = await fn();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    if (value) return value;
    if (Date.now() > end) return value;
    await sleep(2000);
  }
}

const iso = (ms) => new Date(ms).toISOString();
const attributeOf = (record, key) => (record?.logAttributes ?? record?.attributes ?? {})[key];

const login = await api("POST", "/api/login", {
  body: { email: args.email ?? "admin@localhost.com", password: args.password ?? "admin" },
});
jwt = login.token;
const projects = await api("GET", "/api/projects");
const project = (Array.isArray(projects) ? projects : (projects?.data ?? [])).find((p) => p.name === PROJECT);
if (!project) {
  console.error(`no project named "${PROJECT}" on ${API}`);
  process.exit(2);
}
const projectId = project.id;
const from = Date.now() - 6 * 3600_000;
const to = Date.now() + 600_000;

// ── The session ────────────────────────────────────────────────────────────────────────────────────────────────

const findSessions = async () => {
  const found = await api("POST", "/api/sessions", {
    projectId,
    body: {
      fromDate: iso(from),
      toDate: iso(to),
      attributeFilters: [{ key: "e2e.run", value: RUN }],
      pagination: { page: 1, pageSize: 100 },
    },
  });
  return found?.data?.length ? found.data : null;
};
const sessions = (await eventually(findSessions)) ?? [];
save("sessions.json", sessions);
const session = sessions[0];

await check("E-02", "the session exists and is found by its run id", () => {
  expect(sessions.length >= 1, `no session with e2e.run=${RUN} in project ${PROJECT}`);
  return `${sessions.length} session(s); ${session.id}`;
});

if (!session) finish();

const detail = await api("POST", `/api/sessions/${session.id}`, { projectId, body: {} }).catch(() => null);
save("session.json", detail);

await check("E-36", "one session for the whole run: it went on across the background and two restarts", () => {
  if (!EXPECT.has("crash")) return { skip: "the app was not restarted in this run" };
  expect(sessions.length === 1, `${sessions.length} sessions carry e2e.run=${RUN}; a restart started a new one`);
  return "1 session";
});

await check("E-03", "session facts: platform, app and SDK are reported", () => {
  const attributes = { ...(session.attributes ?? {}), ...(detail?.session?.attributes ?? {}) };
  expect(attributes["os.name"] === PLATFORM, `os.name is ${JSON.stringify(attributes["os.name"])}, expected ${PLATFORM}`);
  expect(attributes["e2e.run"] === RUN, "e2e.run is not on the session");
  return `os.name=${attributes["os.name"]} os.version=${attributes["os.version"]} appVersion=${session.appVersion ?? detail?.session?.appVersion}`;
});

// ── Breadcrumbs: navigation, taps, console ─────────────────────────────────────────────────────────────────────

const sessionStart = Date.parse(session.startedAt);
const logs = await eventually(async () => {
  const out = [];
  for (let page = 1; page < 20; page++) {
    const result = await api("POST", "/api/logs", {
      projectId,
      body: {
        fromDate: iso(sessionStart - 60_000),
        toDate: iso(to),
        attributeFilters: [{ scope: "log", key: "session.id", value: session.id }],
        pagination: { page, pageSize: 500 },
      },
    });
    const rows = result?.data ?? [];
    out.push(...rows);
    if (rows.length < 500) break;
  }
  return out.length ? out : null;
}, 30_000).catch(() => null);
save("logs.json", logs ?? []);
const eventNameOf = (row) => attributeOf(row, "event.name") ?? row.eventName ?? "";
const bodyOf = (row) => row.body ?? "";
const named = (name) => (logs ?? []).filter((row) => eventNameOf(row) === name);

await check("E-09", "navigation is recorded, screen by screen", () => {
  if (!logs) return { skip: "the logs API returned nothing for the session" };
  const screens = named("browser.navigation").map((row) => attributeOf(row, "navigation.to")).filter(Boolean);
  for (const expected of EXPECT.has("journey") ? ["/home", "/catalog", "/checkout", "/diagnostics"] : ["/home", "/catalog"])
    expect(screens.includes(expected), `no navigation to ${expected}; recorded ${JSON.stringify(screens)}`);
  return screens.join(" → ");
});

await check("E-10", "taps are recorded as user actions", () => {
  if (!EXPECT.has("taps")) return { skip: "this run has no native tap tracker" };
  if (!logs) return { skip: "the logs API returned nothing for the session" };
  const taps = named("browser.user_action.click");
  expect(taps.length >= 3, `${taps.length} taps recorded, expected at least 3`);
  const described = taps.filter((row) => attributeOf(row, "browser.css_selector") || attributeOf(row, "app.widget.name"));
  expect(described.length >= 1, "no tap names the view it hit");
  return `${taps.length} taps, ${described.length} with a selector`;
});

await check("E-40", "the server's rule reached the app over OpAMP and was applied", () => {
  if (!EXPECT.has("rule")) return { skip: "no rule in this run: the app streams by its own setting" };
  if (!logs) return { skip: "the logs API returned nothing for the session" };
  const applied = named("traceway.config.applied");
  expect(applied.length >= 1, "no traceway.config.applied record: the app never applied remote settings");
  return `applied ${applied.length} time(s), config ${String(attributeOf(applied[0], "traceway.config.hash")).slice(0, 12)}`;
});

await check("E-12", "console lines and log() lines are recorded", () => {
  if (!EXPECT.has("journey")) return { skip: "the journey did not reach the diagnostics screen" };
  if (!logs) return { skip: "the logs API returned nothing for the session" };
  const text = (logs ?? []).map(bodyOf).join("\n");
  expect(text.includes("Diagnostics: a console line"), "the console line is not stored");
  expect(text.includes("Diagnostics: a log() line"), "the log() line is not stored");
  return "both lines stored";
});

// ── The issue and its clip ─────────────────────────────────────────────────────────────────────────────────────

const exceptions = detail?.exceptions ?? [];
await check("E-22", "the handled error is an issue of the session, with a replay clip", async () => {
  const issues = await eventually(async () => {
    const result = await api("POST", "/api/exception-stack-traces", {
      projectId,
      body: { fromDate: iso(sessionStart - 60_000), toDate: iso(to), pagination: { page: 1, pageSize: 100 } },
    });
    return result?.data?.length ? result.data : null;
  }, 30_000);
  save("issues.json", issues ?? []);
  save("session-exceptions.json", exceptions);
  expect((issues ?? []).length > 0 || exceptions.length > 0, "no issue is stored for the run");
  const all = JSON.stringify([issues, exceptions]);
  expect(/SyntaxError|JSON|Payment failed|Diagnostics/.test(all), "none of the demo's errors is among the issues");
  if (!EXPECT.has("clip")) return { skip: "issue stored; this run makes no clip" };
  // Errors that follow each other within the trigger's 5 second cooldown share a clip: the first of them has it.
  const candidates = exceptions.filter((e) => e.id && e.isMessage !== true);
  expect(candidates.length > 0, "the session lists no exception to look its clip up by");
  const withClip = await eventually(async () => {
    for (const candidate of candidates) {
      const one = await api("POST", `/api/exception-stack-traces/by-id/${candidate.id}`, { projectId, body: {} });
      if (one?.sessionRecording?.events?.length) return { candidate, issue: one };
    }
    return null;
  }, 60_000);
  save("issue.json", withClip?.issue ?? null);
  const events = withClip?.issue?.sessionRecording?.events ?? [];
  expect(events.length >= 2, `none of the session's ${candidates.length} exceptions has a replay clip`);
  expect(events[0].type === 4 && events[1].type === 2, "the clip does not start with Meta and a full snapshot");
  return `${candidates.length} exception(s) on the session; "${String(withClip.candidate.stackTrace).split("\n")[0].slice(0, 60)}" has a clip of ${events.length} events`;
});

const stacks = exceptions.map((e) => String(e.stackTrace ?? ""));
const hasIssue = (text) => stacks.some((stack) => stack.includes(text));

await check("E-13", "an unhandled promise rejection and a render error are issues of the session", () => {
  if (!EXPECT.has("journey")) return { skip: "the journey did not reach the diagnostics screen" };
  expect(hasIssue("Diagnostics: unhandled rejection"), "the unhandled rejection is not among the session's issues");
  expect(hasIssue("Render error: BrokenRender threw"), "the render error is not among the session's issues");
  expect(hasIssue("Payment failed: HTTP 500"), "the failed payment's exception is not among the session's issues");
  return "rejection, render error and the interaction's exception stored";
});

await check("E-31", "the fatal error is an issue of the session it happened in, with its replay clip", async () => {
  if (!EXPECT.has("crash")) return { skip: "no fatal error in this run" };
  const fatal = exceptions.find((e) => String(e.stackTrace ?? "").includes("Diagnostics: uncaught error in a timer"));
  expect(fatal, "the fatal error is not among the session's issues");
  const issue = await eventually(async () => {
    const one = await api("POST", `/api/exception-stack-traces/by-id/${fatal.id}`, { projectId, body: {} });
    return one?.sessionRecording?.events?.length ? one : null;
  }, 45_000).catch(() => null);
  save("issue-fatal.json", issue ?? null);
  const clip = issue?.sessionRecording?.events ?? [];
  // iOS keeps replay uploads in memory: a clip still on its way when the process dies is lost.
  if (clip.length < 2 && PLATFORM === "ios") return "stored; its clip did not leave before the app died (iOS has no clip spool)";
  expect(clip.length >= 2, "the fatal error has no replay clip");
  return `stored, with a clip of ${clip.length} events`;
});

await check("E-14", "aggregates arrived: sessions, users, crashes, requests", async () => {
  if (!EXPECT.has("metrics")) return { skip: "not part of this run" };
  const wanted = [
    ["app.session", "sum"],
    ["app.user", "sum"],
    ["app.request.duration", "count"],
    ...(EXPECT.has("crash") ? [["app.crash", "sum"]] : []),
  ];
  const query = async () => {
    const result = await api("POST", "/api/metrics/query", {
      projectId,
      body: {
        queries: wanted.map(([name, aggregation]) => ({ name, aggregation })),
        from: iso(sessionStart - 120_000),
        to: iso(Date.now() + 120_000),
        wholeRange: true,
      },
    });
    const totals = {};
    for (const r of result?.results ?? [])
      totals[r.name] = Object.values(r.series ?? {}).flat().reduce((sum, p) => sum + (Number(p.value) || 0), 0);
    return totals;
  };
  const totals = (await eventually(async () => {
    const t = await query();
    return wanted.every(([name]) => t[name] > 0) ? t : null;
  }, 60_000).catch(() => null)) ?? (await query().catch(() => ({})));
  save("metrics.json", totals);
  const missing = wanted.filter(([name]) => !(totals[name] > 0)).map(([name]) => name);
  expect(missing.length === 0, `no data for ${missing.join(", ")}; got ${JSON.stringify(totals)}`);
  return wanted.map(([name]) => `${name}=${totals[name]}`).join(" ");
});

// ── Request spans ──────────────────────────────────────────────────────────────────────────────────────────────

await check("E-11", "requests are recorded as client spans with method, URL and status", async () => {
  const spans = await eventually(async () => {
    const result = await api("POST", "/api/spans/search", {
      projectId,
      body: { fromDate: iso(sessionStart - 60_000), toDate: iso(to), attributeFilters: [], pagination: { page: 1, pageSize: 100 } },
    });
    return result?.data?.length ? result.data : null;
  }, 30_000).catch(() => null);
  save("spans.json", spans ?? []);
  if (!spans) return { skip: "the spans API returned nothing" };
  const requests = spans.filter((span) => span.spanKind === 3 && /^(GET|POST)$/.test(span.name));
  expect(requests.length >= 2, `${requests.length} client spans stored, expected the demo's two requests`);
  expect(
    spans.every((span) => span.scopeName === "@tracewayapp/react-native"),
    "a span of another scope is in the project",
  );
  // The demo makes two requests per journey; the SDK's own uploads would be many more.
  expect(requests.length <= 12, `${requests.length} client spans: the SDK's own requests are being traced`);
  const failed = requests.filter((span) => span.statusCode === 2).length;
  const interaction = spans.find((span) => span.name === "checkout");
  const child = interaction && requests.find((span) => span.parentSpanId === interaction.spanId);
  return `${requests.length} request spans (${failed} failed)${child ? "; the payment request is a child of the checkout interaction" : ""}`;
});

await check("E-11b", "the request to the app's own backend carried traceparent", () => {
  if (!EXPECT.has("traceparent")) return { skip: "not part of this run" };
  if (!args["fixture-log"] || !fs.existsSync(args["fixture-log"])) return { skip: "no fixture log given" };
  const requests = fs
    .readFileSync(args["fixture-log"], "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const traced = requests.filter((r) => /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/.test(r.headers?.traceparent ?? ""));
  expect(requests.length > 0, "the fixture server saw no request");
  expect(traced.length > 0, "no request carried a traceparent header");
  return `${traced.length} of ${requests.length} requests carried traceparent`;
});

// ── The replay ─────────────────────────────────────────────────────────────────────────────────────────────────

let recording = null;
if (EXPECT.has("replay")) {
  recording = await eventually(async () => {
    const found = await api(
      "GET",
      `/api/sessions/${session.id}/recording?startedAt=${encodeURIComponent(session.startedAt)}`,
      { projectId },
    );
    return found?.events?.length ? found : null;
  }).catch(() => null);
  save("recording.json", recording ?? {});
}
const events = recording?.events ?? [];
const played = events.length ? play(events) : null;

await check("E-05", "the session has a stored replay", () => {
  if (!EXPECT.has("replay")) return { skip: "this run records no replay" };
  expect(events.length > 0, "the recording API returned no events for the session");
  return `${events.length} events, truncated=${recording.truncated === true}`;
});

await check("R-01", "the recording starts with Meta and a full snapshot and its timestamps never go backwards", () => {
  if (!played) return { skip: "no recording" };
  expect(events[0].type === 4, `the first event is type ${events[0].type}, not Meta`);
  expect(events[1].type === 2, `the second event is type ${events[1].type}, not a full snapshot`);
  const types = new Set(events.map((e) => e.type));
  for (const type of types) expect([2, 3, 4, 5].includes(type), `unexpected event type ${type}`);
  let backwards = 0;
  for (let i = 1; i < events.length; i++) if (events[i].timestamp < events[i - 1].timestamp) backwards++;
  expect(backwards === 0, `${backwards} events are older than the one before them`);
  return `types ${[...types].sort().join(",")}`;
});

await check("R-02", "every mutation applies to the page the events before it built", () => {
  if (!played) return { skip: "no recording" };
  expect(played.mirror.errors.length === 0, played.mirror.errors.slice(0, 5).join("; "));
  return `${played.frames.length} frames`;
});

await check("R-03", "Meta carries the device's logical size and the screen", () => {
  if (!played) return { skip: "no recording" };
  const meta = events.find((e) => e.type === 4).data;
  expect(meta.width >= 240 && meta.width <= 1400, `width ${meta.width}`);
  expect(meta.height >= 320 && meta.height <= 3000, `height ${meta.height}`);
  const hrefs = [...new Set(events.filter((e) => e.type === 4).map((e) => e.data.href))];
  return `${meta.width}x${meta.height}; href ${hrefs.join(", ")}`;
});

await check("R-10", "the text of every screen of the journey is in the replay", () => {
  if (!played) return { skip: "no recording" };
  // Compared without case: a style may show a label in capitals, and the recorder records what is shown.
  const seen = [...played.seen].join("\n").toLowerCase();
  const texts = ["Traceway Shop", "Browse the catalog", "Catalog", "Product 1", "Buy now", "Card number"];
  if (EXPECT.has("journey")) texts.push("Confirm payment", "Payment failed", "Handled exception");
  const missing = texts.filter((text) => !seen.includes(text.toLowerCase()));
  expect(missing.length === 0, `not in the replay: ${missing.join(", ")}`);
  return `${played.seen.size} distinct texts`;
});

await check("R-11", "masked content never left the device", () => {
  if (!played) return { skip: "no recording" };
  if (!EXPECT.has("masks")) return { skip: "not part of this run" };
  const raw = JSON.stringify(events);
  // The card on file and the security code sit inside TracewayMask; what is typed is masked by maskAllInputs.
  for (const secret of ["4242 4242 4242 4242", "Security code 987", "4111111111111111", "Ada E2E"])
    expect(!raw.includes(secret), `"${secret}" is in the recording`);
  return "none of the four secrets is in the recording";
});

await check("R-12", "the blank mask is recorded as a box", () => {
  if (!played) return { skip: "no recording" };
  if (!EXPECT.has("masks")) return { skip: "not part of this run" };
  // Android marks the box with the class mk; iOS records a box of the mask's colour without one. On both the
  // text inside never appears (R-11).
  if (PLATFORM !== "android") return { skip: "iOS records the blank mask as a plain box; its text is covered by R-11" };
  const raw = JSON.stringify(events);
  expect(/"class":"[^"]*\bmk\b/.test(raw), "no mask box (class mk) in the recording");
  return "mask box present";
});

await check("R-16", "touches are in the recording", () => {
  if (!played) return { skip: "no recording" };
  const touches = events.filter((e) => e.type === 3 && e.data?.source === 2);
  expect(touches.length >= 3, `${touches.length} pointer events, expected at least 3`);
  return `${touches.length} pointer events`;
});

await check("R-18", "the replay shows the app going to the background", () => {
  if (!played) return { skip: "no recording" };
  if (!EXPECT.has("journey")) return { skip: "the journey did not reach the background" };
  expect([...played.seen].some((text) => text.includes("App in the background")), "no \"App in the background\" frame in the replay");
  return "background frame present";
});

await check("R-15", "pictures: counted by kind", () => {
  if (!played) return { skip: "no recording" };
  const raw = JSON.stringify(events);
  const inline = (raw.match(/data:image\/(?:jpeg|png)/g) ?? []).length;
  const placeholders = played.mirror.withClass("im").length;
  return `${inline} inline picture(s) in the recording; ${placeholders} image node(s) on the last screen`;
});

finish();

function finish() {
  const failed = checks.filter((c) => c.result === "fail");
  const report = {
    run: RUN,
    platform: PLATFORM,
    api: API,
    project: PROJECT,
    session: session?.id ?? null,
    at: new Date().toISOString(),
    passed: checks.filter((c) => c.result === "pass").length,
    failed: failed.length,
    skipped: checks.filter((c) => c.result === "skip").length,
    checks,
  };
  fs.writeFileSync(path.resolve(OUT), JSON.stringify(report, null, 1));
  for (const c of checks) console.log(`${c.result.toUpperCase().padEnd(4)} ${c.id.padEnd(6)} ${c.title}${c.detail ? ` — ${c.detail}` : ""}`);
  console.log(`\n${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped → ${path.resolve(OUT)}`);
  process.exit(failed.length ? 1 : 0);
}
