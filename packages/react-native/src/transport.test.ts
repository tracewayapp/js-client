import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gunzipSync, strFromU8 } from "fflate";
import { sendReport } from "./transport.js";

describe("sendReport", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs gzipped JSON with Content-Encoding: gzip and resolves with the status", async () => {
    const ok = await sendReport(
      "https://example.com/api/report",
      "tok",
      '{"hello":"world"}',
    );
    expect(ok).toBe(200);

    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://example.com/api/report");
    const i = init as RequestInit;
    expect(i.method).toBe("POST");
    const headers = i.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer tok");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Content-Encoding"]).toBe("gzip");

    const body = i.body;
    expect(body).toBeInstanceOf(Uint8Array);
    const decompressed = strFromU8(gunzipSync(body as Uint8Array));
    expect(decompressed).toBe('{"hello":"world"}');
  });

  it("resolves with the status of an answer that is not a success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 503 }));
    const ok = await sendReport("https://example.com/api/report", "tok", "{}");
    expect(ok).toBe(503);
  });

  it("rejects after 30 seconds without an answer, and aborts the request", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((_url: string, init: RequestInit) => {
          signal = init.signal ?? undefined;
          return new Promise(() => {});
        }),
      );
      const sent = sendReport("https://example.com/api/report", "tok", "{}");
      const outcome = sent.then(
        () => "answered",
        () => "gave up",
      );
      await vi.advanceTimersByTimeAsync(29_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome).toBe("gave up");
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
