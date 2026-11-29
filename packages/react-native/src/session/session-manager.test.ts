import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../storage.js";
import { SessionManager, type SessionInfo } from "./session-manager.js";

const MINUTE = 60_000;

function manager(store = new MemoryStore(), clock = { now: 1_795_000_000_000 }) {
  const started: Array<{ session: SessionInfo; resumed: boolean }> = [];
  const ended: Array<{ session: SessionInfo; endedAtMs: number; earlierRun: boolean }> = [];
  const state = { foreground: true };
  const sessions = new SessionManager({
    store,
    storeKey: "traceway:session:test",
    now: () => clock.now,
    foreground: () => state.foreground,
    onStart: (session, resumed) => started.push({ session, resumed }),
    onEnd: (session, endedAtMs, earlierRun) =>
      ended.push({ session, endedAtMs, earlierRun }),
  });
  return { sessions, started, ended, clock, store, state };
}

describe("SessionManager", () => {
  it("starts one session per run", () => {
    const { sessions, started } = manager();
    sessions.start();
    expect(started).toHaveLength(1);
    expect(started[0]!.resumed).toBe(false);
    expect(sessions.currentId()).toMatch(/^[0-9a-f-]{36}$/);
    sessions.stop();
  });

  it("a restart inside the inactivity window continues the session", () => {
    const first = manager();
    first.sessions.start();
    const id = first.sessions.currentId();
    first.sessions.stop();

    const clock = { now: first.clock.now + 5 * MINUTE };
    const second = manager(first.store, clock);
    second.sessions.start();
    expect(second.sessions.currentId()).toBe(id);
    expect(second.started[0]!.resumed).toBe(true);
    expect(second.ended).toHaveLength(0);
    second.sessions.stop();
  });

  it("a session an earlier run left open is ended at its last activity before the next starts", () => {
    const first = manager();
    first.sessions.start();
    const id = first.sessions.currentId();
    first.clock.now += 2 * MINUTE;
    first.sessions.leave();
    const leftAt = first.clock.now;
    // The process is killed in the background: no stop().

    const clock = { now: leftAt + 3 * 60 * MINUTE };
    const second = manager(first.store, clock);
    second.sessions.start();
    expect(second.ended).toEqual([
      {
        session: { id, startedAtMs: leftAt - 2 * MINUTE },
        endedAtMs: leftAt,
        earlierRun: true,
      },
    ]);
    expect(second.sessions.currentId()).not.toBe(id);
    expect(second.started[0]!.resumed).toBe(false);
    second.sessions.stop();
  });

  it("returning from the background after the timeout ends the session where the user left it", () => {
    const { sessions, started, ended, clock } = manager();
    sessions.start();
    const first = sessions.currentId();
    clock.now += MINUTE;
    sessions.leave();
    const leftAt = clock.now;
    clock.now += 20 * MINUTE;
    sessions.resume();
    expect(ended).toHaveLength(1);
    expect(ended[0]!.session.id).toBe(first);
    expect(ended[0]!.endedAtMs).toBe(leftAt);
    expect(ended[0]!.earlierRun).toBe(false);
    expect(started).toHaveLength(2);
    expect(sessions.currentId()).not.toBe(first);
    sessions.stop();
  });

  it("returning inside the timeout keeps the session", () => {
    const { sessions, started, ended, clock } = manager();
    sessions.start();
    const first = sessions.currentId();
    sessions.leave();
    clock.now += 14 * MINUTE;
    sessions.resume();
    expect(sessions.currentId()).toBe(first);
    expect(started).toHaveLength(1);
    expect(ended).toHaveLength(0);
    sessions.stop();
  });

  it("ends a session after an hour whatever the activity", () => {
    const { sessions, ended, clock } = manager();
    sessions.start();
    for (let i = 0; i < 7; i++) {
      clock.now += 10 * MINUTE;
      sessions.markActivity();
    }
    expect(ended).toHaveLength(1);
    expect(ended[0]!.endedAtMs).toBe(clock.now - 10 * MINUTE);
    sessions.stop();
  });

  it("while the app is open the periodic check counts as activity; in the background it does not", () => {
    vi.useFakeTimers();
    try {
      const { sessions, ended, clock, state } = manager();
      sessions.start();
      const first = sessions.currentId();
      for (let i = 0; i < 40; i++) {
        clock.now += 30_000;
        vi.advanceTimersByTime(30_000);
      }
      // 20 minutes in the foreground: still the same session.
      expect(sessions.currentId()).toBe(first);
      state.foreground = false;
      sessions.leave();
      for (let i = 0; i < 40; i++) {
        clock.now += 30_000;
        vi.advanceTimersByTime(30_000);
      }
      expect(ended).toHaveLength(1);
      expect(sessions.currentId()).toBeNull();
      sessions.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a stored session it cannot read", () => {
    const store = new MemoryStore();
    store.set("traceway:session:test", '{"id":"not-a-uuid","startedAtMs":"x"}');
    const { sessions, started, ended } = manager(store);
    sessions.start();
    expect(started).toHaveLength(1);
    expect(ended).toHaveLength(0);
    sessions.stop();
  });
});
