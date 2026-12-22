import { describe, expect, it } from "vitest";
import { consoleText, safeJson } from "./safe-json.js";

describe("an Error in a console line or in action data", () => {
  it("is written as its name, message and stack, which are not enumerable", () => {
    const error = new TypeError("cart is undefined");
    const text = consoleText(["save failed", error]);
    expect(text.split("\n")[0]).toBe("save failed TypeError: cart is undefined");
    expect(text).toContain("safe-json.test");
    expect(JSON.parse(safeJson({ error, attempt: 2 }))).toEqual({
      error: expect.stringMatching(/^TypeError: cart is undefined\n/),
      attempt: 2,
    });
  });

  it("has its name and message when there is no stack, and at most 4,096 characters of one", () => {
    const bare = new RangeError("too many items");
    delete (bare as { stack?: string }).stack;
    expect(consoleText([bare])).toBe("RangeError: too many items");

    // JavaScriptCore: the frames only.
    const frames = new Error("boom");
    frames.stack = "save@https://app.test/app.js:10:4\n" + "x".repeat(5000);
    const text = consoleText([frames]);
    expect(text.startsWith("Error: boom\nsave@https://app.test/app.js:10:4\n")).toBe(true);
    expect(text).toHaveLength("Error: boom\n".length + 4096);
  });

  it("runs no getter of the error or of its class, and so leaves out a stack the engine would write with them", () => {
    let reads = 0;
    class AppError extends Error {
      get name(): string {
        reads++;
        return "AppError";
      }
    }
    const error = new AppError("declined");
    expect(consoleText([error])).toBe("Error: declined");
    Object.defineProperty(error, "message", { get: () => (reads++, "from a getter") });
    expect(consoleText([error])).toBe("Error");

    // A stack the app computes itself is not the engine's.
    const computed = new Error("boom");
    Object.defineProperty(computed, "stack", { get: () => (reads++, "from a getter") });
    expect(consoleText([computed])).toBe("Error: boom");
    expect(reads).toBe(0);
  });
});

describe("the work one console line may cost", () => {
  /** Counts what the serializer asks of `target`: listing its keys, and reading one of them. */
  function counted<T extends object>(target: T): { value: T; lists: number; reads: number } {
    const counts = { value: target, lists: 0, reads: 0 };
    counts.value = new Proxy(target, {
      ownKeys: (t) => (counts.lists++, Reflect.ownKeys(t)),
      getOwnPropertyDescriptor: (t, key) => (counts.reads++, Reflect.getOwnPropertyDescriptor(t, key)),
    });
    return counts;
  }

  it("reads the first thousand items of a large array without listing its million keys", () => {
    const list = counted(new Array(1_000_000).fill(7));
    const text = consoleText([list.value]);
    expect(JSON.parse(text)).toHaveLength(1000);
    expect(list.lists).toBe(0);
    // The items written and the array's length.
    expect(list.reads).toBeLessThanOrEqual(1001);
  });

  it("never lists the keys of a typed array, whatever its size", () => {
    const listed: unknown[] = [];
    const keys = Object.keys;
    const bytes = new Uint8Array(1_000_000).fill(7);
    Object.keys = ((value: object) => (listed.push(value), keys(value))) as typeof Object.keys;
    let text: string;
    try {
      text = consoleText([{ chunk: bytes }]);
    } finally {
      Object.keys = keys;
    }
    expect(listed).not.toContain(bytes);
    // As JSON writes a typed array, the first thousand values of it.
    const written = JSON.parse(text).chunk;
    expect(Object.keys(written)).toHaveLength(999);
    expect(written["0"]).toBe(7);
  });

  it("stops at a thousand values across nested arrays", () => {
    const rows = Array.from({ length: 50 }, () => counted(new Array(100_000).fill(1)));
    consoleText([rows.map((row) => row.value)]);
    expect(rows.reduce((sum, row) => sum + row.lists, 0)).toBe(0);
    expect(rows.reduce((sum, row) => sum + row.reads, 0)).toBeLessThanOrEqual(1000 + rows.length);
  });

  it("cuts a long string, on its own or inside an object, at 16,384 characters", () => {
    const long = "x".repeat(5_000_000);
    expect(consoleText([long])).toHaveLength(16_384);
    expect(consoleText(["a", long, long]).length).toBeLessThanOrEqual(16_384);
    expect(safeJson({ body: long, more: [long, long] }).length).toBeLessThanOrEqual(16_384 + 64);
    expect(JSON.parse(safeJson({ body: long, id: 4 })).id).toBe(4);
  });

  it("preserves own __proto__ properties without dropping them or mutating prototypes", () => {
    const parsedObj = JSON.parse('{"__proto__":{"admin":true},"ok":1}');
    expect(safeJson(parsedObj)).toBe('{"__proto__":{"admin":true},"ok":1}');

    const primitiveProto = Object.defineProperty({ a: 2 }, "__proto__", {
      value: "literal",
      enumerable: true,
    });
    expect(safeJson(primitiveProto)).toBe('{"a":2,"__proto__":"literal"}');
  });
});
