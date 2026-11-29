// The part of `react-native` the SDK uses, for type-checking this package without installing React Native
// (a peer dependency that brings a toolchain with it). An app compiles against the real types.
declare module "react-native" {
  import type * as React from "react";

  export const NativeModules: Record<string, unknown>;
  export const Platform: { OS: string; Version: string | number };
  export const Dimensions: {
    get(name: "window" | "screen"): { width: number; height: number };
  };
  export const PixelRatio: { get(): number };
  export const AppState: {
    currentState: string | null;
    addEventListener(
      type: "change",
      listener: (state: string) => void,
    ): { remove(): void };
  };
  export class NativeEventEmitter {
    constructor(module?: unknown);
    addListener(
      event: string,
      listener: (payload: never) => void,
    ): { remove(): void };
  }
  export interface ViewProps {
    children?: React.ReactNode;
    testID?: string;
    nativeID?: string;
    collapsable?: boolean;
    style?: unknown;
    [prop: string]: unknown;
  }
  export const View: React.ComponentType<ViewProps>;
}
