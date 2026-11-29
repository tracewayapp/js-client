import { ControlState, ceilingsFrom, defaultSettings } from "@tracewayapp/core";
import { describe, expect, it, vi } from "vitest";
import { MetricsRecorder } from "./metrics-recorder.js";

const SESSION = "0a1b2c3d-0000-4000-8000-000000000001";

function recorder(options: { sampleRate?: number; session?: string | null } = {}) {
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
    now: () => 1_795_000_000_000,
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
});
