import { vi, type Mock } from "vitest";
import { NativeModules } from "./react-native-stub";

/**
 * The native module as the SDK sees it, with every call recorded. `engine.running` is the one recorder of the
 * process, as on Android and iOS: `replayStart` answers true when it already runs, and `replayStop` stops it
 * whoever started it.
 */
export function installFakeNative(overrides: Record<string, unknown> = {}): {
  native: Record<string, Mock>;
  storage: Map<string, string>;
  engine: { running: boolean };
} {
  const storage = new Map<string, string>();
  const engine = { running: false };
  const native = {
    getConstants: vi.fn(() => ({
      nativeSdkVersion: "2.1.0",
      appVersion: "3.4.5",
      appBuild: "77",
      appId: "com.example.shop",
      device: {
        "os.name": "android",
        "os.version": "16",
        "os.major": "16",
        "device.model.identifier": "Pixel 9",
        "device.manufacturer": "Google",
        "device.form_factor": "phone",
      },
    })),
    storageGet: vi.fn((key: string) => storage.get(key) ?? null),
    storageSet: vi.fn((key: string, value: string | null) => {
      if (value === null) storage.delete(key);
      else storage.set(key, value);
    }),
    replayStart: vi.fn(async () => (engine.running = true)),
    replayApply: vi.fn(),
    replaySetSession: vi.fn(),
    replayFlush: vi.fn(async () => true),
    replaySetScreen: vi.fn(),
    replayStats: vi.fn(async () => ({
      "traceway.collection.bytes": 2048,
      "traceway.collection.events": 12,
      "traceway.collection.dropped": 0,
      "traceway.replay.failed_segments": 0,
    })),
    replayDrain: vi.fn(async () => true),
    replayStop: vi.fn(() => {
      engine.running = false;
    }),
    addListener: vi.fn(),
    removeListeners: vi.fn(),
    ...overrides,
  } as Record<string, Mock>;
  NativeModules.TracewayReactNative = native;
  return { native, storage, engine };
}

/** Lets promise callbacks that are already queued run. */
export async function settle(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}
