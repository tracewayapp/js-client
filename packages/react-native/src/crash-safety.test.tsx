// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render } from "@testing-library/react";
import { TracewayProvider } from "./provider.js";
import { TracewayReactNativeClient } from "./client.js";
import {
  init,
  captureException,
  captureMessage,
  recordAction,
  flush,
  _getClient,
  _resetForTesting,
} from "./sdk.js";
import { installFetchInstrumentation, setApiHost } from "./fetch-instrumentation.js";
import { installXhrInstrumentation } from "./xhr-instrumentation.js";

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_XHR = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
const ORIGINAL_CONSOLE = { ...console };
const DSN = "tok@https://traceway.example.com/api/report";

function restoreGlobals(): void {
  _resetForTesting();
  globalThis.fetch = ORIGINAL_FETCH;
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = ORIGINAL_XHR;
  Object.assign(console, ORIGINAL_CONSOLE);
  delete (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
  vi.restoreAllMocks();
  vi.useRealTimers();
}

describe("init and the provider with a connection string they cannot use", () => {
  let warn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    warn = vi.fn();
    console.warn = warn as unknown as typeof console.warn;
    globalThis.fetch = vi.fn().mockResolvedValue({ status: 200 }) as unknown as typeof fetch;
  });

  afterEach(restoreGlobals);

  it.each([undefined, null, "", "no-at-sign", "@https://host", "tok@", 42, {}])(
    "init(%j) does not throw, warns once and leaves the SDK off",
    async (connectionString) => {
      const before = globalThis.fetch;
      expect(() => init(connectionString as unknown as string)).not.toThrow();
      expect(() => init(connectionString as unknown as string)).not.toThrow();
      expect(_getClient()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("Traceway");
      // Nothing was installed, and every other function is a no-op.
      expect(globalThis.fetch).toBe(before);
      captureException(new Error("boom"));
      captureMessage("hello");
      recordAction("cart", "add");
      await flush();
      expect(before).not.toHaveBeenCalled();
    },
  );

  it("the provider renders the app when the build has no connection string", () => {
    const { getByText } = render(
      <TracewayProvider connectionString={undefined as unknown as string}>
        <div>the app</div>
      </TracewayProvider>,
    );
    expect(getByText("the app")).toBeDefined();
    expect(_getClient()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("a second init", () => {
  afterEach(restoreGlobals);

  it("installs nothing again: one network action per request, one log per console line, one report per error", async () => {
    const inner = vi.fn().mockResolvedValue({ status: 200, headers: new Headers() });
    globalThis.fetch = inner as unknown as typeof fetch;
    let handler: ((error: Error, isFatal?: boolean) => void) | undefined;
    const previous = vi.fn();
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => handler ?? previous,
      setGlobalHandler: (next: typeof handler) => (handler = next),
    };
    console.log = vi.fn() as unknown as typeof console.log;

    init(DSN, { debounceMs: 60_000 });
    const first = _getClient()!;
    // A provider that mounts again, or a second entry point.
    init(DSN, { debounceMs: 60_000 });
    init(DSN, { debounceMs: 60_000 });
    expect(_getClient()).toBe(first);

    await fetch("https://api.example.com/users");
    console.log("one line");
    expect(first.bufferedActions()).toHaveLength(1);
    expect(first.bufferedLogs()).toHaveLength(1);

    const add = vi.spyOn(first, "addException");
    handler!(new Error("crash"), true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(previous).toHaveBeenCalledTimes(1);
  });
});

describe("the fetch wrapper leaves the app's request as it was", () => {
  let client: TracewayReactNativeClient;

  beforeEach(() => {
    setApiHost(null);
  });

  afterEach(restoreGlobals);

  it("keeps the headers of a Request object when it adds the trace header", async () => {
    client = new TracewayReactNativeClient(DSN, {
      debounceMs: 60_000,
      distributedTraceHosts: ["api.example.com"],
    });
    let sent: Request | undefined;
    // As fetch does: the request is `new Request(input, init)`, where `init.headers` replaces the input's.
    globalThis.fetch = ((input: RequestInfo, init?: RequestInit) => {
      sent = new Request(input, init);
      return Promise.resolve({ status: 200, headers: new Headers() });
    }) as unknown as typeof fetch;
    installFetchInstrumentation(client);

    await fetch(
      new Request("https://api.example.com/orders", {
        method: "POST",
        headers: { Authorization: "Bearer app-token", "Content-Type": "application/json" },
        body: "{}",
      }),
    );

    expect(sent!.headers.get("traceway-trace-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent!.headers.get("Authorization")).toBe("Bearer app-token");
    expect(sent!.headers.get("Content-Type")).toBe("application/json");
    expect(sent!.method).toBe("POST");
  });

  it("gives an argument fetch rejects to fetch, instead of throwing where the app called it", async () => {
    client = new TracewayReactNativeClient(DSN, { debounceMs: 60_000 });
    const refused = new TypeError("Failed to parse URL");
    globalThis.fetch = (() => Promise.reject(refused)) as unknown as typeof fetch;
    installFetchInstrumentation(client);

    for (const input of [undefined, null, { toString: () => { throw new Error("no"); } }]) {
      let returned: unknown;
      expect(() => (returned = fetch(input as unknown as string))).not.toThrow();
      await expect(returned).rejects.toBe(refused);
    }
  });

  it("returns the app's response when reporting a 5xx fails", async () => {
    client = new TracewayReactNativeClient(DSN, {
      debounceMs: 60_000,
      captureHttpServerErrors: true,
    });
    const response = { status: 503, headers: new Headers() };
    globalThis.fetch = (() => Promise.resolve(response)) as unknown as typeof fetch;
    installFetchInstrumentation(client);
    vi.spyOn(client, "captureHttpServerError").mockImplementation(() => {
      throw new Error("the SDK failed");
    });

    await expect(fetch("https://api.example.com/orders")).resolves.toBe(response);
  });
});

describe("React Native's fetch, which is made of XMLHttpRequest", () => {
  afterEach(restoreGlobals);

  /** The least of an XMLHttpRequest: `send` answers 200 in the next task. */
  class FakeXhr {
    status = 0;
    statusText = "";
    private listeners: Record<string, Array<() => void>> = {};
    open(_method: string, _url: string): void {}
    send(_body?: unknown): void {
      setTimeout(() => {
        this.status = 200;
        for (const listener of this.listeners.load ?? []) listener();
      }, 0);
    }
    getResponseHeader(): string | null {
      return null;
    }
    addEventListener(type: string, listener: () => void): void {
      (this.listeners[type] ??= []).push(listener);
    }
    removeEventListener(type: string, listener: () => void): void {
      this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener);
    }
  }

  it("is recorded once, not as a fetch and again as the XMLHttpRequest under it", async () => {
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXhr;
    // As the whatwg-fetch polyfill React Native ships: the request is opened and sent inside the promise's executor.
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      new Promise((resolve) => {
        const xhr = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
        xhr.open(init?.method ?? "GET", input);
        xhr.addEventListener("load", () => resolve({ status: xhr.status, headers: new Headers() }));
        xhr.send(init?.body);
      })) as unknown as typeof fetch;
    const client = new TracewayReactNativeClient(DSN, { debounceMs: 60_000 });
    installFetchInstrumentation(client);
    installXhrInstrumentation(client);

    await fetch("https://api.example.com/users");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(client.bufferedActions()).toHaveLength(1);

    // A request the app makes with XMLHttpRequest itself is still recorded.
    const direct = new (globalThis as unknown as { XMLHttpRequest: typeof FakeXhr }).XMLHttpRequest();
    direct.open("GET", "https://api.example.com/direct");
    direct.send();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(client.bufferedActions()).toHaveLength(2);
  });
});
