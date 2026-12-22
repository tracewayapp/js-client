import { ControlState, ceilingsFrom, defaultSettings, unitHash } from "@tracewayapp/core";
import { describe, expect, it, vi } from "vitest";
import { OtlpHttpSender } from "../otel/transport.js";
import { MetricsRecorder } from "./metrics-recorder.js";

const SESSION = "0a1b2c3d-0000-4000-8000-000000000001";

function recorder(
  options: { sampleRate?: number; session?: string | null; stored?: { value: string | null }; day?: { now: number } } = {},
) {
  const settings = defaultSettings();
  settings.metrics.sampleRate = options.sampleRate ?? 1;
  const control = new ControlState(settings, ceilingsFrom());
  const bodies: Array<Record<string, any>> = [];
  const metrics = new MetricsRecorder({
    control,
    sessionId: () => (options.session === undefined ? SESSION : options.session),
    resource: () => ({
      "service.name": "com.example.shop",
      "service.version": "3.4.5",
      "os.name": "ios",
      "service.instance.id": "never-in-a-metrics-payload",
      "session.id": SESSION,
    }),
    send: async (body) => void bodies.push(JSON.parse(body)),
    scope: { name: "@tracewayapp/react-native", version: "2.1.0" },
    now: () => options.day?.now ?? 1_795_000_000_000,
    storage: options.stored
      ? { get: () => options.stored!.value, set: (value) => (options.stored!.value = value) }
      : undefined,
    installationId: () => "01a226c9-ad11-77a4-b9aa-dcf98eb34dc6",
  });
  metrics.start();
  const names = (body: Record<string, any>) =>
    body.resourceMetrics[0].scopeMetrics[0].metrics.map((m: { name: string }) => m.name);
  const resource = (body: Record<string, any>) =>
    Object.fromEntries(
      body.resourceMetrics[0].resource.attributes.map(
        (a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]],
      ),
    );
  return { metrics, bodies, names, resource, control };
}

function span(attributes: Record<string, unknown>, ms = 120) {
  return { attributes, duration: [0, ms * 1e6] } as never;
}

describe("MetricsRecorder", () => {
  it("counts a session once, and not one an earlier run counted", async () => {
    const { metrics, bodies, names } = recorder();
    metrics.sessionStarted(SESSION);
    metrics.sessionStarted(SESSION);
    metrics.sessionStarted("0a1b2c3d-0000-4000-8000-000000000002", true);
    metrics.flush();
    await metrics.settled();
    expect(bodies).toHaveLength(1);
    expect(names(bodies[0]!)).toEqual(["app.session"]);
    const point = bodies[0]!.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0];
    expect(Number(point.asDouble ?? point.asInt)).toBe(1);
    metrics.stop();
  });

  it("counts a user once a day, and once a day for each thing that went wrong for them", async () => {
    const stored = { value: null as string | null };
    const day = { now: 1_795_000_000_000 };
    const first = recorder({ stored, day });
    const sum = (body: Record<string, any>, name: string, issue?: string) =>
      body.resourceMetrics[0].scopeMetrics[0].metrics
        .filter((m: { name: string }) => m.name === name)
        .flatMap((m: any) => m.sum.dataPoints)
        .filter((p: any) => !issue || p.attributes.some((a: any) => a.key === "issue" && a.value.stringValue === issue))
        .reduce((total: number, p: any) => total + Number(p.asDouble ?? p.asInt), 0);
    first.metrics.sessionStarted(SESSION);
    first.metrics.crash();
    first.metrics.crash();
    first.metrics.onRequest(span({ "server.address": "api.example.com", "error.type": "timeout" }));
    first.metrics.flush();
    await first.metrics.settled();
    expect(sum(first.bodies[0]!, "app.user")).toBe(1);
    expect(sum(first.bodies[0]!, "app.crash")).toBe(2);
    expect(sum(first.bodies[0]!, "app.user.affected", "crash")).toBe(1);
    expect(sum(first.bodies[0]!, "app.user.affected", "failed_request")).toBe(1);
    first.metrics.stop();

    // The app is started again the same day: the user was counted, a new session is.
    const again = recorder({ stored, day });
    again.metrics.sessionStarted("0a1b2c3d-0000-4000-8000-000000000009");
    again.metrics.crash();
    again.metrics.flush();
    await again.metrics.settled();
    expect(again.names(again.bodies[0]!).sort()).toEqual(["app.crash", "app.session"]);
    again.metrics.stop();

    // The next day counts them again.
    day.now += 86_400_000;
    const tomorrow = recorder({ stored, day });
    tomorrow.metrics.sessionStarted("0a1b2c3d-0000-4000-8000-00000000000a");
    tomorrow.metrics.flush();
    await tomorrow.metrics.settled();
    expect(sum(tomorrow.bodies[0]!, "app.user")).toBe(1);
    tomorrow.metrics.stop();
  });

  it("counts no user without a store that outlives the run", async () => {
    const { metrics, bodies, names } = recorder();
    metrics.sessionStarted(SESSION);
    metrics.crash();
    metrics.flush();
    await metrics.settled();
    expect(names(bodies[0]!).sort()).toEqual(["app.crash", "app.session"]);
    metrics.stop();
  });

  it("aggregates requests by host with the mobile metric names", async () => {
    const { metrics, bodies, names } = recorder();
    metrics.onRequest(span({ "server.address": "API.example.com", "http.response.status_code": 200, "http.response.body.size": 512 }));
    metrics.onRequest(span({ "server.address": "api.example.com", "http.response.status_code": 503, "error.type": "503" }));
    metrics.onRequest(span({ "server.address": "api.example.com", "http.response.status_code": 404, "error.type": "404" }));
    metrics.onRequest(span({ "url.full": "no host" }));
    metrics.flush();
    await metrics.settled();
    expect(names(bodies[0]!).sort()).toEqual([
      "app.request.bytes",
      "app.request.duration",
      "app.request.failed",
      "app.request.failed.total",
    ]);
    const all = bodies[0]!.resourceMetrics[0].scopeMetrics[0].metrics;
    const value = (name: string) => {
      const point = all.find((m: { name: string }) => m.name === name).sum.dataPoints[0];
      return Number(point.asDouble ?? point.asInt);
    };
    // A 404 is the server's answer, not a failed request.
    expect(value("app.request.failed")).toBe(1);
    expect(value("app.request.failed.total")).toBe(3);
    metrics.stop();
  });

  it("the payload carries its dimensions and no session, user or instance id", async () => {
    const { metrics, bodies, resource } = recorder();
    metrics.setDimension("plan", "pro");
    metrics.count("cart.item_added", 2, { category: "books", sku: "x", third: "dropped" });
    metrics.flush();
    await metrics.settled();
    const attributes = resource(bodies[0]!);
    expect(attributes).toMatchObject({
      "traceway.metrics": "aggregated",
      "traceway.sample_rate": 1,
      "service.name": "com.example.shop",
      "service.version": "3.4.5",
      "os.name": "ios",
      "custom.plan": "pro",
    });
    expect(String(attributes["traceway.batch_id"])).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(bodies[0])).not.toContain("never-in-a-metrics-payload");
    expect(JSON.stringify(bodies[0])).not.toContain(SESSION);
    const dims = bodies[0]!.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0].attributes.map(
      (a: { key: string }) => a.key,
    );
    expect(dims.sort()).toEqual(["category", "sku"]);
    metrics.stop();
  });

  it("refuses reserved and malformed metric names", async () => {
    const { metrics, bodies } = recorder();
    metrics.metric("app.start.duration", 10);
    metrics.metric("Checkout Time", 10);
    metrics.count("traceway.fake");
    metrics.flush();
    await metrics.settled();
    expect(bodies).toHaveLength(0);
    metrics.stop();
  });

  it("records nothing for a session outside the sample rate or without a session", async () => {
    const sampled = recorder({ sampleRate: 0.000001 });
    sampled.metrics.sessionStarted(SESSION);
    sampled.metrics.count("cart.item_added");
    sampled.metrics.flush();
    await sampled.metrics.settled();
    expect(sampled.bodies).toHaveLength(0);
    sampled.metrics.stop();

    const none = recorder({ session: null });
    none.metrics.count("cart.item_added");
    none.metrics.flush();
    await none.metrics.settled();
    expect(none.bodies).toHaveLength(0);
    none.metrics.stop();
  });

  it("uploads on the settings' interval, at least every 30 seconds apart", async () => {
    vi.useFakeTimers();
    try {
      const { metrics, bodies } = recorder();
      metrics.count("cart.item_added");
      await vi.advanceTimersByTimeAsync(299_000);
      expect(bodies).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bodies).toHaveLength(1);
      metrics.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a payload sent again states when it is sent now and that it is a resend (js-n4)", async () => {
    vi.useFakeTimers();
    try {
      const settings = defaultSettings();
      settings.metrics.sampleRate = 1;
      const posted: Array<Record<string, unknown>> = [];
      // The recorder's payload goes through the SDK's sender, as in the client. The first upload gets no answer.
      const sender = new OtlpHttpSender("https://traceway.example.com/api/otel/v1/metrics", () => ({}), async (_url, init) => {
        const body = JSON.parse(String(init.body));
        posted.push(Object.fromEntries(body.resourceMetrics[0].resource.attributes.map(
          (a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]],
        )));
        if (posted.length === 1) throw new Error("Network request failed");
        return { ok: true, status: 200 };
      }, true);
      const metrics = new MetricsRecorder({
        control: new ControlState(settings, ceilingsFrom()),
        sessionId: () => SESSION,
        resource: () => ({ "service.name": "com.example.shop" }),
        send: (...args) => sender.send(...args),
        scope: { name: "@tracewayapp/react-native", version: "2.1.0" },
        installationId: () => "01a226c9-ad11-77a4-b9aa-dcf98eb34dc6",
      });
      metrics.start();
      metrics.count("cart.item_added");
      metrics.flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(posted).toHaveLength(1);
      expect(posted[0]!["traceway.retry"]).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(posted).toHaveLength(2);
      // The server takes "received minus sent_at" as the device's clock error, and refuses a second copy of a
      // batch only when it says it is a resend.
      expect({
        sameBatch: posted[1]!["traceway.batch_id"] === posted[0]!["traceway.batch_id"],
        retry: posted[1]!["traceway.retry"],
        sentLaterMs: Number(posted[1]!["traceway.sent_at"]) - Number(posted[0]!["traceway.sent_at"]),
      }).toEqual({ sameBatch: true, retry: true, sentLaterMs: 5_000 });
      metrics.stop();
      sender.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts app.user.affected{issue=failed_request} even when the session is unsampled", async () => {
    // Pick a session outside sampleRate=0.5 and an installation inside sampleRate=0.5.
    const installationId = "01a226c9-ad11-77a4-b9aa-dcf98eb34dc6";
    const installHash = unitHash(installationId);
    // Find a session whose hash is higher than installHash so we can set sampleRate between them.
    let unsampledSession = "";
    for (let i = 0; i < 1000; i++) {
      const candidate = `session-${i}`;
      if (unitHash(candidate) > installHash + 0.05) {
        unsampledSession = candidate;
        break;
      }
    }
    const sampleRate = Math.min(0.99, installHash + 0.02);
    expect(unitHash(installationId)).toBeLessThan(sampleRate);
    expect(unitHash(unsampledSession)).toBeGreaterThanOrEqual(sampleRate);

    const stored = { value: null as string | null };
    const { metrics, bodies, names } = recorder({
      sampleRate,
      session: unsampledSession,
      stored,
    });
    metrics.onRequest(
      span({ "server.address": "api.example.com", "error.type": "timeout" }),
    );
    metrics.flush();
    await metrics.settled();
    expect(bodies).toHaveLength(1);
    expect(names(bodies[0]!).sort()).toEqual(["app.user", "app.user.affected"]);
    const affected = bodies[0]!.resourceMetrics[0].scopeMetrics[0].metrics.find(
      (m: { name: string }) => m.name === "app.user.affected",
    );
    expect(affected.sum.dataPoints[0].attributes).toEqual([
      { key: "issue", value: { stringValue: "failed_request" } },
    ]);
    metrics.stop();
  });

  it("removes settled upload promises from the tracking set so memory does not grow", async () => {
    const { metrics } = recorder();
    for (let i = 0; i < 20; i++) {
      metrics.count("cart.item_added");
      metrics.flush();
    }
    await metrics.settled();
    expect((metrics as any).uploads.size).toBe(0);
    metrics.stop();
  });
});
