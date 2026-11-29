import { describe, expect, it } from "vitest";
import { decodeUtf8, encodeUtf8 } from "./wire.js";

const SAMPLES = [
  "",
  "plain ascii",
  "naïve café",
  "日本語のテキスト",
  "emoji 😀 and 👨‍👩‍👧",
  "\u0000\u007f\u0080߿ࠀ￿",
  "lone \ud800 high and \udc00 low",
];

describe("utf-8 without the Encoding API", () => {
  it("encodes to the bytes TextEncoder writes", () => {
    for (const text of SAMPLES)
      expect(Array.from(encodeUtf8(text))).toEqual(Array.from(new TextEncoder().encode(text)));
  });

  it("decodes to the text TextDecoder reads", () => {
    for (const text of SAMPLES) {
      const bytes = new TextEncoder().encode(text);
      expect(decodeUtf8(bytes)).toBe(new TextDecoder().decode(bytes));
    }
  });

  it("reads bytes that are not UTF-8 as U+FFFD and goes on", () => {
    for (const bytes of [
      [0x61, 0xff, 0x62],
      [0xc3],
      [0xe2, 0x82],
      [0xc0, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0x80, 0x61],
    ]) {
      const decoded = decodeUtf8(Uint8Array.from(bytes));
      expect(decoded).toContain("�");
      expect(decoded.replace(/�/g, "")).toBe(
        new TextDecoder().decode(Uint8Array.from(bytes)).replace(/�/g, ""),
      );
    }
  });
});
