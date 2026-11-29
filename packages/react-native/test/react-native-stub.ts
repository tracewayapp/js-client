// What the tests see as `react-native`: the few APIs `src/platform.ts` takes from it, as plain objects a test can
// change. The package is a peer dependency the test run does not install.

import { createElement, type ReactNode } from "react";

type Listener = (...args: unknown[]) => void;

export const NativeModules: Record<string, unknown> = {};

export const Platform = { OS: "android", Version: 35 as string | number };

export const Dimensions = {
  get: (_name: string) => ({ width: 360, height: 780 }),
};

export const PixelRatio = { get: () => 2 };

const appStateListeners = new Set<Listener>();

export const AppState = {
  currentState: "active" as string,
  addEventListener(_type: string, listener: Listener) {
    appStateListeners.add(listener);
    return { remove: () => appStateListeners.delete(listener) };
  },
  /** Test helper: the app changed state. */
  emit(state: string) {
    AppState.currentState = state;
    for (const listener of [...appStateListeners]) listener(state);
  },
  listenerCount: () => appStateListeners.size,
};

const nativeListeners = new Map<string, Set<Listener>>();

export class NativeEventEmitter {
  constructor(_module?: unknown) {}
  addListener(event: string, listener: Listener) {
    let set = nativeListeners.get(event);
    if (!set) nativeListeners.set(event, (set = new Set()));
    set.add(listener);
    return { remove: () => set!.delete(listener) };
  }
}

/** Test helper: the native module emitted `event`. */
export function emitNative(event: string, payload: unknown): void {
  for (const listener of [...(nativeListeners.get(event) ?? [])]) listener(payload);
}

export function resetReactNativeStub(): void {
  for (const key of Object.keys(NativeModules)) delete NativeModules[key];
  appStateListeners.clear();
  nativeListeners.clear();
  AppState.currentState = "active";
  Platform.OS = "android";
  Platform.Version = 35;
}

/** Renders as a `div` that keeps the props a test looks at. */
export function View(props: Record<string, unknown>) {
  const { testID, nativeID, collapsable, children, ...rest } = props;
  return createElement(
    "div",
    {
      "data-testid": testID,
      "data-nativeid": nativeID,
      "data-collapsable": String(collapsable),
      ...rest,
    },
    children as ReactNode,
  );
}
