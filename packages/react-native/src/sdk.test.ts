import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeNative, settle } from "../test/fake-native";
import { resetReactNativeStub } from "../test/react-native-stub";
import * as traceway from "./index.js";

let logs: InMemoryLogRecordExporter;

beforeEach(() => {
  resetReactNativeStub();
  installFakeNative();
  logs = new InMemoryLogRecordExporter();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200 })));
  traceway.init({
    token: "test-token",
    baseUrl: "https://traceway.example.com",
    remoteConfig: false,
    recordAllSessions: true,
    logExporter: logs,
    spanExporter: new InMemorySpanExporter(),
  });
});

afterEach(async () => {
  await traceway.shutdown();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function navigations() {
  await traceway.flush();
  return logs
    .getFinishedLogRecords()
    .filter((record) => record.eventName === "browser.navigation")
    .map((record) => record.attributes);
}

describe("the top-level API", () => {
  it("recordNavigation(path, action, from, route) reports the screen arrived at", async () => {
    traceway.recordNavigation("/orders/42", "push", "/orders", "/orders/:id");
    const [navigation] = await navigations();
    expect(navigation).toMatchObject({
      "navigation.to": "/orders/42",
      "navigation.from": "/orders",
      "navigation.action": "push",
      "app.screen.route": "/orders/:id",
      "app.screen.name": "/orders/:id",
    });
  });

  it("the screen left defaults to the one reported before", async () => {
    traceway.recordNavigation("Home");
    traceway.recordNavigation("Orders", "push");
    const [, second] = await navigations();
    expect(second!["navigation.from"]).toBe("Home");
    expect(second!["navigation.to"]).toBe("Orders");
  });

  it("still reads the 1.x recordNavigation(from, to)", async () => {
    traceway.recordNavigation("Home", "Orders");
    traceway.recordNavigation("Orders", "Checkout");
    const [first, second] = await navigations();
    expect(first).toMatchObject({ "navigation.from": "Home", "navigation.to": "Orders", "navigation.action": "push" });
    expect(second).toMatchObject({ "navigation.from": "Orders", "navigation.to": "Checkout" });
  });

  it("captureExceptionWithAttributes and setDeviceAttributes still do what their 2.x names do", async () => {
    traceway.setDeviceAttributes({ tenant: "acme" });
    traceway.captureExceptionWithAttributes(new Error("old name"), { step: "pay" });
    await traceway.flush();
    const exception = logs.getFinishedLogRecords().find((r) => r.eventName === "exception")!;
    expect(exception.attributes.step).toBe("pay");
    expect(exception.attributes.tenant).toBe("acme");
  });

  it("getInstanceId and currentSessionId answer after init and not after shutdown", async () => {
    expect(traceway.getInstanceId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(traceway.currentSessionId()).toMatch(/^[0-9a-f-]{36}$/);
    await traceway.shutdown();
    expect(traceway.getInstanceId()).toBeNull();
    expect(traceway.currentSessionId()).toBeNull();
  });
});

describe("shutdown() not awaited, then init() (js-n3)", () => {
  it("leaves the recorder the new client started running", async () => {
    await traceway.shutdown();
    const { native, engine } = installFakeNative();
    const options = {
      token: "test-token",
      baseUrl: "https://traceway.example.com",
      remoteConfig: false,
      spanExporter: new InMemorySpanExporter(),
    };
    // The old client's last flush waits for its upload to be answered.
    const answers: Array<() => void> = [];
    const slow = new InMemoryLogRecordExporter();
    const exportNow = slow.export.bind(slow);
    slow.export = (records, done) => {
      answers.push(() => exportNow(records, done));
    };
    traceway.init({ ...options, logExporter: slow });
    await settle();
    expect(engine.running).toBe(true);

    // Logout, a consent change: the app does not wait for the old client.
    const stopped = traceway.shutdown();
    traceway.init({ ...options, logExporter: logs });
    await settle();
    expect(native.replayStart).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    for (const answer of answers.splice(0)) answer();
    await stopped;
    await settle();
    expect(engine.running).toBe(true);
  });
});
