import type { Mode, TracewayImagePolicy } from "@tracewayapp/core";
import {
  AppState,
  Dimensions,
  NativeEventEmitter,
  NativeModules,
  PixelRatio,
  Platform,
} from "react-native";

/**
 * Everything the SDK takes from React Native and from its own native module (`android/`, `ios/` of this package),
 * in one place. The native module is optional: without it (Expo Go, a bundle without the pod or the Gradle
 * project) the SDK sends its telemetry the same way and records no replay.
 */

/** What the native module reports about the app and the device, read once at start. */
export interface NativeConstants {
  /** Version of the Traceway Android or iOS SDK the replay comes from. */
  nativeSdkVersion?: string;
  appVersion?: string;
  appBuild?: string;
  appId?: string;
  /** Resource attributes of the device and OS, with the keys of the Android and iOS SDKs. */
  device?: Record<string, string>;
}

export interface NativeReplayOptions {
  token: string;
  /** The `/api/recordings` endpoint. */
  url: string;
  debug: boolean;
  fps?: number;
  maxBufferFrames?: number;
}

export interface NativeReplaySettings {
  mode: Mode;
  maxAgeMs: number;
  sessionSampled: boolean;
  maskAllInputs: boolean;
  images: TracewayImagePolicy;
}

/** A tap as the native touch tracker describes it, with the fields the Android and iOS SDKs record. */
export interface NativeTap {
  x: number;
  y: number;
  selector?: string;
  tag?: string;
  id?: string;
  text?: string;
  label?: string;
}

export interface TracewayNativeModule {
  getConstants?(): NativeConstants;
  /** Synchronous: the stored value, or null. */
  storageGet(key: string): string | null;
  storageSet(key: string, value: string | null): void;
  /** False when the recorder could not start. */
  replayStart(options: NativeReplayOptions): Promise<boolean>;
  replayApply(settings: NativeReplaySettings): void;
  replaySetSession(sessionId: string | null): void;
  /** Whether a clip could be made. `fatal` assembles and stores it before the call returns to the queue. */
  replayFlush(
    lookbackMs: number,
    exceptionId: string | null,
    fatal: boolean,
  ): Promise<boolean>;
  replaySetScreen(name: string | null): void;
  replayStats(): Promise<Record<string, number>>;
  replayDrain(timeoutMs: number): Promise<boolean>;
  replayStop(): void;
  addListener?(event: string): void;
  removeListeners?(count: number): void;
}

export const NATIVE_MODULE_NAME = "TracewayReactNative";
export const TAP_EVENT = "TracewayTap";

export function nativeModule(): TracewayNativeModule | null {
  try {
    const found = (NativeModules as Record<string, unknown> | undefined)?.[
      NATIVE_MODULE_NAME
    ] as TracewayNativeModule | undefined;
    return found && typeof found.replayStart === "function" ? found : null;
  } catch {
    return null;
  }
}

export function nativeConstants(
  module: TracewayNativeModule | null,
): NativeConstants {
  if (!module) return {};
  try {
    // A legacy module carries its constants as properties, a TurboModule behind getConstants().
    const constants =
      typeof module.getConstants === "function"
        ? module.getConstants()
        : (module as unknown as NativeConstants);
    return constants && typeof constants === "object" ? constants : {};
  } catch {
    return {};
  }
}

/** Calls `listener` for every tap the native touch tracker reports; the result stops it. */
export function onNativeTap(
  module: TracewayNativeModule,
  listener: (tap: NativeTap) => void,
): () => void {
  const emitter = new NativeEventEmitter(module as never);
  const subscription = emitter.addListener(TAP_EVENT, listener as never);
  return () => subscription.remove();
}

export type AppStateStatus = "active" | "background" | "inactive" | string;

/** Calls `listener` when the app goes to the foreground or background; the result stops it. */
export function onAppState(listener: (state: AppStateStatus) => void): () => void {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}

export function appState(): AppStateStatus {
  return AppState.currentState ?? "active";
}

/**
 * Whether React Native compresses a request body itself. On Android its networking module gzips a string body
 * that carries `Content-Encoding: gzip`, and takes that header off a binary body, so bytes compressed in
 * JavaScript arrive without it and the server cannot read them. On iOS the body is sent as it is given.
 */
export function compressesRequestBodies(): boolean {
  return Platform.OS === "android";
}

export function osName(): string {
  return String(Platform.OS);
}

export function osVersion(): string {
  return String(Platform.Version ?? "");
}

/** The window in density-independent points, `<width>x<height>`, as the mobile SDKs' `viewport`. */
export function viewport(): string | undefined {
  try {
    const { width, height } = Dimensions.get("window");
    if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
    return `${Math.round(width)}x${Math.round(height)}`;
  } catch {
    return undefined;
  }
}

export function screenInfo(): Record<string, string> {
  const info: Record<string, string> = {};
  try {
    const { width, height } = Dimensions.get("screen");
    const scale = PixelRatio.get();
    if (Number.isFinite(width) && Number.isFinite(height) && Number.isFinite(scale)) {
      info["screen.resolution"] = `${Math.round(width * scale)}x${Math.round(height * scale)}`;
      info["screen.density"] = scale.toFixed(1);
    }
  } catch {
    // Without a screen there is nothing to report.
  }
  return info;
}
