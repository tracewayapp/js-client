import { guarded } from "@tracewayapp/core";
import type { TracewayNativeModule } from "./platform.js";

/**
 * Where the SDK keeps what has to outlive the JavaScript context: the instance id, the last remote settings, the
 * session. Reads are synchronous, as `init()` is.
 */
export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

/** Lasts as long as the JavaScript context: what the SDK has without its native module (Expo Go). */
export class MemoryStore implements KeyValueStore {
  private readonly values = new Map<string, string>();

  get(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  set(key: string, value: string | null): void {
    if (value === null) this.values.delete(key);
    else this.values.set(key, value);
  }
}

/**
 * The native module's store (SharedPreferences, UserDefaults). A key is read from the native side once and then
 * kept here, so a session's activity does not cross to native code on every read.
 */
export class NativeStore implements KeyValueStore {
  private readonly cache = new Map<string, string | null>();

  constructor(private readonly native: TracewayNativeModule) {}

  get(key: string): string | null {
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const stored = guarded("storage", () => this.native.storageGet(key), null);
    const value = typeof stored === "string" ? stored : null;
    this.cache.set(key, value);
    return value;
  }

  set(key: string, value: string | null): void {
    if (this.cache.get(key) === value && this.cache.has(key)) return;
    this.cache.set(key, value);
    guarded("storage", () => this.native.storageSet(key, value));
  }
}
