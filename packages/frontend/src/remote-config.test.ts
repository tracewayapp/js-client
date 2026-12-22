import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { encodeServerToAgent } from "@tracewayapp/opamp";

vi.mock("@rrweb/record", () => {
  const record = Object.assign(
    vi.fn(() => () => {}),
    { takeFullSnapshot: vi.fn() },
  );
  return { record };
});

import { TracewayFrontendClient } from "./client.js";
import { record } from "@rrweb/record";

let serverDocument: Record<string, unknown>;
let opampBodies: string[];
let client: TracewayFrontendClient;
let logExporter: InMemoryLogRecordExporter;
/** When set, the server answers a poll only once this settles. */
let serverWaits: Promise<void> | null = null;

function hashOf(doc: Record<string, unknown>): Uint8Array {
  const text = JSON.stringify(doc);
  let h = 7;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 251;
  return Uint8Array.from([h, text.length % 256]);
}

beforeEach(() => {
  serverDocument = { schemaVersion: 1 };
  opampBodies = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/api/otel/v1/opamp")) {
      await serverWaits;
      opampBodies.push(
        new TextDecoder("latin1").decode(init!.body as Uint8Array),
      );
      return new Response(
        encodeServerToAgent({
          flags: 0,
          capabilities: 3,
          heartbeatIntervalSeconds: 300,
          remoteConfig: {
            configMap: {
              traceway: {
                body: new TextEncoder().encode(JSON.stringify(serverDocument)),
                contentType: "application/json",
              },
            },
            configHash: hashOf(serverDocument),
          },
        }) as BodyInit,
      );
    }
    return new Response(null, { status: 200 });
  });
});

afterEach(async () => {
  await client?.shutdown();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

function start(sessionRecording = false): TracewayFrontendClient {
  logExporter = new InMemoryLogRecordExporter();
  client = new TracewayFrontendClient({
    token: "tok",
    baseUrl: "https://traceway.test",
    logExporter,
    spanExporter: new InMemorySpanExporter(),
    sessionRecording,
    captureWebVitals: false,
    captureResourceTiming: false,
  });
  client.start();
  return client;
}

async function exported(name: string): Promise<ReadableLogRecord[]> {
  await client.flush();
  return logExporter
    .getFinishedLogRecords()
    .filter((r) => r.eventName === name);
}

describe("remote config over OpAMP", () => {
  it("applies the server's settings and keeps them for the next page", async () => {
    serverDocument = {
      schemaVersion: 1,
      signals: { custom: { mode: "stream" } },
    };
    start();
    await vi.waitFor(() =>
      expect(client.control.remoteOverlay()).not.toBeNull(),
    );
    client.track("opened_cart");
    expect(await exported("opened_cart")).toHaveLength(1);
    expect(await exported("traceway.config.applied")).toHaveLength(1);
    expect(opampBodies[0]).toContain("service.instance.id");
    expect(opampBodies[0]).toContain(client.instanceId);

    await client.shutdown();
    const nextPage = new TracewayFrontendClient({ token: "tok", baseUrl: "https://traceway.test", remoteConfig: true });
    expect(nextPage.control.settings().signals.custom.mode).toBe("stream");
  });

  it("describes global attributes so rules can target users", async () => {
    start();
    await vi.waitFor(() => expect(opampBodies.length).toBeGreaterThan(0));
    client.setAttribute("user.id", "u-9481");
    await client.refreshConfig();
    expect(opampBodies.at(-1)).toContain("u-9481");
  });

  it("starts a capture with replay that is pending while rrweb still waits for the page's load (js-r3)", async () => {
    vi.mocked(record.takeFullSnapshot).mockImplementation(() => {
      throw new Error("please take full snapshot after start recording");
    });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      serverDocument = {
        schemaVersion: 1,
        captures: [{
          id: "cap-early",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          lookbackSeconds: 600,
          signals: ["*"],
          replay: true,
        }],
      };
      let answer!: () => void;
      serverWaits = new Promise<void>((resolve) => { answer = resolve; });
      start(true);
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      answer();
      await vi.waitFor(() => expect(client.control.settings().captures).toHaveLength(1));
      // The first poll has answered; what it started has run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      expect((await exported("traceway.capture.started")).map((r) => r.attributes["traceway.capture.id"])).toEqual(["cap-early"]);
    } finally {
      serverWaits = null;
      process.off("unhandledRejection", onRejection);
      vi.mocked(record.takeFullSnapshot).mockReset();
      vi.mocked(record).mockClear();
    }
  });

  it("runs a capture: uploads the lookback once, then streams until it ends", async () => {
    start();
    await vi.waitFor(() =>
      expect(client.control.remoteOverlay()).not.toBeNull(),
    );
    client.track("before_capture");
    expect(await exported("before_capture")).toHaveLength(0);

    serverDocument = {
      schemaVersion: 1,
      captures: [
        {
          id: "cap-1",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          lookbackSeconds: 600,
          signals: ["*"],
        },
      ],
    };
    await client.refreshConfig();
    await vi.waitFor(() =>
      expect(client.control.settings().captures).toHaveLength(1),
    );
    const lookback = await exported("before_capture");
    expect(lookback).toHaveLength(1);
    // Recorded before the capture existed; the server marks a capture as delivered by this attribute.
    expect(lookback[0]!.attributes["traceway.capture.ids"]).toBe('["cap-1"]');
    expect(
      (await exported("traceway.capture.started"))[0]!.attributes[
        "traceway.capture.id"
      ],
    ).toBe("cap-1");

    client.track("during_capture");
    expect(await exported("during_capture")).toHaveLength(1);

    await client.refreshConfig();
    expect(await exported("traceway.capture.started")).toHaveLength(1);
  });
  it("describes itself within the 64 KiB the server takes, however many attributes the app sets", async () => {
    start();
    await vi.waitFor(() => expect(opampBodies.length).toBeGreaterThan(0));
    // The most a description would take of them: 64 attributes of 1,024 characters.
    for (let i = 0; i < 80; i++) client.setAttribute(`feature.flag.${i}`, String(i).repeat(1024).slice(0, 1024));
    client.setAttribute("user.id", "u_42");
    opampBodies = [];
    await client.refreshConfig();
    expect(opampBodies).toHaveLength(1);
    // A poll over the limit is answered 413 and never applies any settings.
    expect(opampBodies[0]!.length).toBeLessThanOrEqual(64 * 1024);
    // The first attributes set are the ones described.
    expect(opampBodies[0]).toContain("feature.flag.0");
  });

  it("counts the page's own load as one navigation for triggers", async () => {
    const navigation = {
      match: { event: { type: "navigation", value: location.pathname } },
    };
    serverDocument = {
      schemaVersion: 1,
      triggers: [
        {
          id: "twice",
          steps: [navigation, navigation],
          actions: [{ type: "emit", eventName: "twice.fired" }],
        },
        {
          id: "once",
          steps: [navigation],
          actions: [{ type: "emit", eventName: "once.fired" }],
        },
      ],
    };
    localStorage.setItem(
      "traceway:config:tok",
      JSON.stringify({
        hash: Array.from(hashOf(serverDocument), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
        body: JSON.stringify(serverDocument),
      }),
    );
    // A module script runs before DOMContentLoaded, which is when the navigation instrumentation reports the load.
    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "loading",
    });
    try {
      start();
      document.dispatchEvent(new Event("DOMContentLoaded"));
    } finally {
      delete (document as unknown as Record<string, unknown>).readyState;
    }
    const fired = (await exported("traceway.trigger.fired")).map(
      (record) => record.attributes["traceway.trigger.id"],
    );
    expect(fired).toEqual(["once"]);
  });

  it("revokes cancelled captures without cancelling local overrides", async () => {
    start();
    await client.refreshConfig();
    serverDocument = {
      captures: [
        { id: "remote", until: new Date(Date.now() + 60_000).toISOString() },
      ],
    };
    await client.refreshConfig();
    expect(client.control.modeFor("custom")).toBe("stream");
    client.runAction({
      type: "stream",
      signals: ["network"],
      durationSeconds: 60,
    });
    serverDocument = { captures: [] };
    await client.refreshConfig();
    expect(client.control.modeFor("custom")).toBe("buffer");
    expect(client.control.modeFor("network")).toBe("stream");
    client.track("after_cancel");
    expect(await exported("after_cancel")).toHaveLength(0);
  });

  it("preserves zero lookback and empty signal selections", async () => {
    start();
    await client.refreshConfig();
    client.track("before_zero_lookback");
    serverDocument = {
      captures: [
        {
          id: "zero",
          until: new Date(Date.now() + 60_000).toISOString(),
          lookbackSeconds: 0,
          signals: [],
        },
      ],
    };
    await client.refreshConfig();
    expect(client.control.settings().captures[0]).toMatchObject({
      lookbackSeconds: 0,
      signals: [],
    });
    expect(await exported("before_zero_lookback")).toHaveLength(0);
    expect(client.control.modeFor("custom")).toBe("buffer");
  });

  it("streams replay for on-demand captures and startReplay triggers even when replay.sessionSampleRate is 0", async () => {
    serverDocument = {
      schemaVersion: 1,
      replay: { mode: "buffer", sessionSampleRate: 0 },
    };
    start(true);
    await vi.waitFor(() =>
      expect(client.control.remoteOverlay()).not.toBeNull(),
    );
    expect((client as any).replay.currentMode()).toBe("buffer");

    // Dashboard capture with replay: true overrides sessionSampleRate: 0.
    serverDocument = {
      schemaVersion: 1,
      replay: { mode: "buffer", sessionSampleRate: 0 },
      captures: [
        {
          id: "cap-replay",
          until: new Date(Date.now() + 60_000).toISOString(),
          lookbackSeconds: 0,
          signals: ["*"],
          replay: true,
        },
      ],
    };
    await client.refreshConfig();
    expect(client.control.hasReplayOverride()).toBe(true);
    expect((client as any).replay.currentMode()).toBe("stream");

    // Removing the capture drops back to buffer.
    serverDocument = {
      schemaVersion: 1,
      replay: { mode: "buffer", sessionSampleRate: 0 },
      captures: [],
    };
    await client.refreshConfig();
    expect(client.control.hasReplayOverride()).toBe(false);
    expect((client as any).replay.currentMode()).toBe("buffer");

    // Trigger startReplay action also overrides sessionSampleRate: 0.
    client.runAction({ type: "startReplay", durationSeconds: 60 });
    expect(client.control.hasReplayOverride()).toBe(true);
    expect((client as any).replay.currentMode()).toBe("stream");
  });

  it("does not confirm cached captures when the initial OpAMP poll fails, and ignores cancelled ones once the server answers", async () => {
    const cachedDoc = {
      schemaVersion: 1,
      captures: [
        {
          id: "cap-stale",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          lookbackSeconds: 600,
          signals: ["*"],
        },
      ],
    };
    localStorage.setItem(
      "traceway:config:tok",
      JSON.stringify({
        hash: Array.from(hashOf(cachedDoc), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
        body: JSON.stringify(cachedDoc),
      }),
    );

    let failFirst = true;
    serverDocument = { schemaVersion: 1, captures: [] };
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/otel/v1/opamp")) {
        if (failFirst) {
          failFirst = false;
          return new Response(null, { status: 503 });
        }
        opampBodies.push(
          new TextDecoder("latin1").decode(init!.body as Uint8Array),
        );
        return new Response(
          encodeServerToAgent({
            flags: 0,
            capabilities: 3,
            heartbeatIntervalSeconds: 300,
            remoteConfig: {
              configMap: {
                traceway: {
                  body: new TextEncoder().encode(JSON.stringify(serverDocument)),
                  contentType: "application/json",
                },
              },
              configHash: hashOf(serverDocument),
            },
          }) as BodyInit,
        );
      }
      return new Response(null, { status: 200 });
    });

    start();
    // Wait for initial 503 poll to settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(await exported("traceway.capture.started")).toHaveLength(0);

    // Server comes back and cancels cap-stale: it must never start.
    await (client as any).opamp.poll();
    // Trigger poll manually by clearing backoff timer through a fresh client poll? Force via stop/start.
    (client as any).opamp.stop();
    (client as any).opamp.start();
    await vi.waitFor(() => expect(opampBodies.length).toBeGreaterThan(0));
    expect(await exported("traceway.capture.started")).toHaveLength(0);
    expect(client.control.settings().captures).toEqual([]);
  });

  it("clears stale cached captures when the server rejects the token with 401", async () => {
    const cachedDoc = {
      schemaVersion: 1,
      captures: [
        {
          id: "cap-stale-401",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          lookbackSeconds: 600,
          signals: ["*"],
        },
      ],
    };
    localStorage.setItem(
      "traceway:config:tok",
      JSON.stringify({
        hash: Array.from(hashOf(cachedDoc), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
        body: JSON.stringify(cachedDoc),
      }),
    );

    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).endsWith("/api/otel/v1/opamp")) {
        return new Response(null, { status: 401 });
      }
      return new Response(null, { status: 200 });
    });

    start();
    await vi.waitFor(() =>
      expect(client.control.settings().captures).toEqual([]),
    );
    expect(localStorage.getItem("traceway:config:tok")).toBeNull();
    expect(client.control.modeFor("custom")).toBe("buffer");
    expect(await exported("traceway.capture.started")).toHaveLength(0);
  });
});
