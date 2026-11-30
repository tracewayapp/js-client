import { afterEach, describe, expect, it, vi } from "vitest";
import { setGuardedDebug } from "./guarded.js";
import { RefusalGate, RefusalGates } from "./refusal-gate.js";

const MINUTE = 60_000;

/** A sender with a batch every 10 seconds for 100 minutes: the seconds at which it asked the server. */
function requestTimes(gate: RefusalGate, answer: (request: number) => number): number[] {
  const at: number[] = [];
  for (let now = 0; now < 100 * MINUTE; now += 10_000) {
    if (gate.paused(now)) continue;
    at.push(now / 1000);
    gate.answered(answer(at.length), now);
  }
  return at;
}

afterEach(() => {
  setGuardedDebug(false);
  vi.restoreAllMocks();
});

// The rule every Traceway SDK follows for a server that refuses its token or its address.
describe("RefusalGate", () => {
  it.each([401, 403, 404])("a server that answers %i is asked again after 1 minute, then 2, 4, 8, 16, 30 and 30", (status) => {
    expect(requestTimes(new RefusalGate(), () => status)).toEqual([0, 60, 180, 420, 900, 1860, 3660, 5460]);
  });

  it("is not paused before a refusal, and the request at the end of a pause is let through", () => {
    const gate = new RefusalGate();
    expect(gate.paused(0)).toBe(false);
    gate.refused(0);
    expect([gate.paused(1), gate.paused(MINUTE - 1), gate.paused(MINUTE)]).toEqual([true, true, false]);
  });

  it("a 2xx after a pause ends the backoff: the next refusal pauses for one minute again", () => {
    const answers = [401, 401, 200, 204, 401, 401];
    expect(requestTimes(new RefusalGate(), (request) => answers[request - 1] ?? 200).slice(0, 7)).toEqual([
      0, 60, 180, 190, 200, 260, 380,
    ]);
  });

  it.each([400, 408, 413, 422, 429, 500, 503, 0])("a %i does not pause, and neither ends nor lengthens a backoff", (status) => {
    const gate = new RefusalGate();
    expect(gate.answered(status, 0)).toBe(false);
    expect(gate.paused(1)).toBe(false);
    // Two refusals, then the probe at 3 minutes gets this answer: the third refusal still pauses for 4 minutes.
    gate.answered(401, 0);
    gate.answered(401, MINUTE);
    gate.answered(status, 3 * MINUTE);
    expect(gate.paused(3 * MINUTE + 1)).toBe(false);
    expect(gate.answered(401, 3 * MINUTE + 5_000)).toBe(true);
    expect([gate.paused(7 * MINUTE + 4_999), gate.paused(7 * MINUTE + 5_000)]).toEqual([true, false]);
  });

  it("a refusal that answers a request sent before the pause began does not lengthen the pause", () => {
    const gate = new RefusalGate();
    // Three requests were under way when the first was refused.
    gate.answered(401, 0);
    gate.answered(401, 200);
    gate.answered(403, 400);
    expect([gate.paused(MINUTE - 1), gate.paused(MINUTE)]).toEqual([true, false]);
    gate.answered(401, MINUTE);
    expect([gate.paused(3 * MINUTE - 1), gate.paused(3 * MINUTE)]).toEqual([true, false]);
  });

  it("a clock that is set back during a pause does not make the pause longer than 30 minutes", () => {
    const gate = new RefusalGate();
    const day = 24 * 60 * MINUTE;
    gate.refused(day);
    expect(gate.paused(day + 1)).toBe(true);
    // The user sets the date back a day: by the clock, the pause would end a day and a minute from now.
    expect(gate.paused(0)).toBe(false);
    gate.refused(0);
    expect([gate.paused(2 * MINUTE - 1), gate.paused(2 * MINUTE)]).toEqual([true, false]);
  });

  it("uses the clock when it is given no time", () => {
    vi.useFakeTimers();
    try {
      const gate = new RefusalGate();
      gate.answered(401);
      vi.advanceTimersByTime(MINUTE - 1);
      expect(gate.paused()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(gate.paused()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a refusal once per endpoint and status in the debug log, and nothing without debug", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    // The module keeps the console.warn it found when it loaded.
    const guarded = await import("./guarded.js");
    const { RefusalGate: Gate } = await import("./refusal-gate.js");
    const gate = new Gate("https://traceway.test/api/otel/v1/logs");
    requestTimes(gate, () => 401);
    expect(warn).not.toHaveBeenCalled();
    guarded.setGuardedDebug(true);
    requestTimes(gate, () => 401);
    requestTimes(new Gate("https://traceway.test/api/otel/v1/traces"), () => 200);
    expect(warn.mock.calls).toEqual([
      [
        "Traceway: https://traceway.test/api/otel/v1/logs answered 401: the token or the address is refused. Uploads to it pause, for a minute at first and up to 30 minutes while it keeps refusing",
      ],
    ]);
    guarded.setGuardedDebug(false);
  });
});

describe("RefusalGates", () => {
  it("keeps one gate per endpoint URL: a refusal of one does not pause another", () => {
    const gates = new RefusalGates();
    const logs = gates.of("https://traceway.test/api/otel/v1/logs");
    expect(gates.of("https://traceway.test/api/otel/v1/logs")).toBe(logs);
    logs.answered(401, 0);
    expect(logs.paused(1)).toBe(true);
    expect(gates.of("https://traceway.test/api/otel/v1/traces").paused(1)).toBe(false);
    expect(new RefusalGates().of("https://traceway.test/api/otel/v1/logs").paused(1)).toBe(false);
  });
});
