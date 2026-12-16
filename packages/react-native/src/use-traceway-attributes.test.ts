// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeAttribute, setAttributes } from "./sdk.js";
import { useTracewayAttributes } from "./use-traceway-attributes.js";

vi.mock("./sdk.js", () => ({
  setAttributes: vi.fn(),
  removeAttribute: vi.fn(),
}));

describe("useTracewayAttributes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("updates attributes when a multiline value becomes two keys", () => {
    const { rerender } = renderHook(
      (attrs: Record<string, string>) => useTracewayAttributes(attrs),
      { initialProps: { note: "hello\nuser=alice" } as Record<string, string> },
    );
    rerender({ note: "hello", user: "alice" });
    expect(setAttributes).toHaveBeenLastCalledWith({ note: "hello", user: "alice" });
  });

  it("removes a dropped key even if Object.prototype has the same name", () => {
    const { rerender } = renderHook(
      (attrs: Record<string, string>) => useTracewayAttributes(attrs),
      { initialProps: { constructor: "widget" } as Record<string, string> },
    );
    rerender({});
    expect(removeAttribute).toHaveBeenCalledWith("constructor");
  });

  it("does not break rendering if a getter throws", () => {
    const attrs = { get plan(): string { throw new Error("unavailable"); } };
    expect(() => renderHook(() => useTracewayAttributes(attrs))).not.toThrow();
    expect(setAttributes).not.toHaveBeenCalled();
  });
});
