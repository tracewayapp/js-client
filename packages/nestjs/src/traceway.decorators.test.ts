import { describe, it, expect, vi, beforeEach } from "vitest";
import { startSpan, endSpan } from "@tracewayapp/backend";
import { Span } from "./traceway.decorators.js";

vi.mock("@tracewayapp/backend", () => ({
  startSpan: vi.fn((name: string) => ({
    id: "span-1",
    name,
    startTime: new Date().toISOString(),
    startedAt: Date.now(),
  })),
  endSpan: vi.fn(),
}));

describe("@Span decorator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves all Reflect metadata keys on the decorated method", () => {
    const store = new WeakMap<object, Map<unknown, unknown>>();
    const reflectAny = Reflect as unknown as Record<string, unknown>;
    const origDefine = reflectAny.defineMetadata;
    const origGet = reflectAny.getMetadata;
    const origKeys = reflectAny.getMetadataKeys;

    reflectAny.defineMetadata = (key: unknown, value: unknown, target: object) => {
      let map = store.get(target);
      if (!map) {
        map = new Map();
        store.set(target, map);
      }
      map.set(key, value);
    };
    reflectAny.getMetadata = (key: unknown, target: object) =>
      store.get(target)?.get(key);
    reflectAny.getMetadataKeys = (target: object) => [
      ...(store.get(target)?.keys() ?? []),
    ];

    try {
      class Controller {
        getUsers() {
          return ["alice"];
        }
      }

      const original = Controller.prototype.getUsers;
      (reflectAny.defineMetadata as Function)("path", "/users", original);
      (reflectAny.defineMetadata as Function)("method", 0, original);
      (reflectAny.defineMetadata as Function)("roles", ["admin"], original);

      const descriptor = Object.getOwnPropertyDescriptor(
        Controller.prototype,
        "getUsers",
      )!;
      const updated = Span("users.list")(
        Controller.prototype,
        "getUsers",
        descriptor,
      )!;
      Object.defineProperty(Controller.prototype, "getUsers", updated);

      const wrapped = Controller.prototype.getUsers;
      expect(wrapped).not.toBe(original);
      expect(wrapped.name).toBe("getUsers");
      expect((reflectAny.getMetadata as Function)("path", wrapped)).toBe("/users");
      expect((reflectAny.getMetadata as Function)("method", wrapped)).toBe(0);
      expect((reflectAny.getMetadata as Function)("roles", wrapped)).toEqual(["admin"]);

      const instance = new Controller();
      expect(instance.getUsers()).toEqual(["alice"]);
      expect(startSpan).toHaveBeenCalledWith("users.list");
      expect(endSpan).toHaveBeenCalledOnce();
    } finally {
      reflectAny.defineMetadata = origDefine;
      reflectAny.getMetadata = origGet;
      reflectAny.getMetadataKeys = origKeys;
    }
  });

  it("wraps async methods and ends the span on both resolve and reject", async () => {
    class Service {
      async ok(x: number) {
        return x * 2;
      }
      async fail() {
        throw new Error("boom");
      }
    }

    for (const key of ["ok", "fail"] as const) {
      const desc = Object.getOwnPropertyDescriptor(Service.prototype, key)!;
      Object.defineProperty(
        Service.prototype,
        key,
        Span()(Service.prototype, key, desc)!,
      );
    }

    const svc = new Service();
    await expect(svc.ok(21)).resolves.toBe(42);
    await expect(svc.fail()).rejects.toThrow("boom");
    expect(startSpan).toHaveBeenCalledTimes(2);
    expect(endSpan).toHaveBeenCalledTimes(2);
  });
});
