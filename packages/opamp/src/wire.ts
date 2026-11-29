/**
 * The protobuf wire format, only as much as OpAMP needs: varints, length-
 * delimited fields and fixed 64-bit doubles. Numbers are JavaScript numbers,
 * which is exact for every value OpAMP carries below 2^53.
 */

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_LENGTH = 2;
export const WIRE_FIXED32 = 5;

// A JavaScript engine without the Encoding API (Hermes before it had TextDecoder, which React Native runs on)
// gets the same bytes from the two functions below.
const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
const decoder = typeof TextDecoder === "function" ? new TextDecoder() : null;

/** UTF-8 bytes of `text`; a lone surrogate becomes U+FFFD, as `TextEncoder` writes it. */
export function utf8Encode(text: string): Uint8Array {
  return encoder ? encoder.encode(text) : encodeUtf8(text);
}

/** `utf8Encode` without `TextEncoder`. */
export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i++;
      } else code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000)
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
  }
  return Uint8Array.from(out);
}

/** The text of UTF-8 `bytes`; a sequence that is not UTF-8 becomes U+FFFD, as `TextDecoder` reads it. */
export function utf8Decode(bytes: Uint8Array): string {
  return decoder ? decoder.decode(bytes) : decodeUtf8(bytes);
}

/** `utf8Decode` without `TextDecoder`. */
export function decodeUtf8(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const first = bytes[i++]!;
    let code = 0xfffd;
    const more = first < 0x80 ? 0 : first >> 5 === 0x6 ? 1 : first >> 4 === 0xe ? 2 : first >> 3 === 0x1e ? 3 : -1;
    if (more === 0) code = first;
    else if (more > 0 && i + more <= bytes.length) {
      let value = first & (0xff >> (more + 2));
      let valid = true;
      for (let k = 0; k < more; k++) {
        const next = bytes[i + k]!;
        if (next >> 6 !== 0x2) valid = false;
        value = (value << 6) | (next & 0x3f);
      }
      const least = more === 1 ? 0x80 : more === 2 ? 0x800 : 0x10000;
      if (valid && value >= least && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)) {
        code = value;
        i += more;
      }
    }
    out += String.fromCodePoint(code);
  }
  return out;
}

export class Writer {
  private chunks: number[] = [];

  varint(value: number): this {
    let v = Math.max(0, Math.floor(value));
    while (v >= 0x80) {
      this.chunks.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    this.chunks.push(v);
    return this;
  }

  tag(field: number, wireType: number): this {
    return this.varint(field * 8 + wireType);
  }

  uint(field: number, value: number): this {
    if (value === 0) return this;
    return this.tag(field, WIRE_VARINT).varint(value);
  }

  /**
   * `always` writes the field even at its zero value. A oneof member needs it: left out, the receiver sees no
   * value at all, not false, 0 or "".
   */
  bool(field: number, value: boolean, always = false): this {
    if (!value && !always) return this;
    return this.tag(field, WIRE_VARINT).varint(value ? 1 : 0);
  }

  bytes(field: number, value: Uint8Array, always = false): this {
    if (value.length === 0 && !always) return this;
    this.tag(field, WIRE_LENGTH).varint(value.length);
    for (const b of value) this.chunks.push(b);
    return this;
  }

  string(field: number, value: string, always = false): this {
    return this.bytes(field, utf8Encode(value), always);
  }

  double(field: number, value: number, always = false): this {
    if (value === 0 && !always) return this;
    const buf = new DataView(new ArrayBuffer(8));
    buf.setFloat64(0, value, true);
    this.tag(field, WIRE_FIXED64);
    for (let i = 0; i < 8; i++) this.chunks.push(buf.getUint8(i));
    return this;
  }

  /** Writes a nested message. An empty message is still written when `always` is set (presence matters). */
  message(field: number, build: (w: Writer) => void, always = false): this {
    const inner = new Writer();
    build(inner);
    const bytes = inner.finish();
    if (bytes.length === 0 && !always) return this;
    this.tag(field, WIRE_LENGTH).varint(bytes.length);
    for (const b of bytes) this.chunks.push(b);
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }
}

export class Reader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  done(): boolean {
    return this.pos >= this.buf.length;
  }

  varint(): number {
    let result = 0;
    let multiplier = 1;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error("truncated varint");
      const byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * multiplier;
      if (byte < 0x80) return result;
      multiplier *= 0x80;
      if (multiplier > 2 ** 70) throw new Error("varint too long");
    }
  }

  tag(): { field: number; wireType: number } {
    const tag = this.varint();
    return { field: Math.floor(tag / 8), wireType: tag % 8 };
  }

  bytes(): Uint8Array {
    const length = this.varint();
    if (this.pos + length > this.buf.length) throw new Error("truncated field");
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }

  string(): string {
    return utf8Decode(this.bytes());
  }

  double(): number {
    if (this.pos + 8 > this.buf.length) throw new Error("truncated double");
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_FIXED64:
        this.pos += 8;
        return;
      case WIRE_LENGTH:
        this.bytes();
        return;
      case WIRE_FIXED32:
        this.pos += 4;
        return;
    }
    throw new Error(`unsupported wire type ${wireType}`);
  }
}
