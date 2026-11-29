import React from "react";
import { View, type ViewProps } from "react-native";

/** The marker the native recorders read: text becomes `*`, pictures become placeholders, the layout stays. */
export const TRACEWAY_MASK = "traceway-mask";
/** The marker for a blank box: nothing inside it is recorded. */
export const TRACEWAY_BLANK = "traceway-blank";

export interface TracewayMaskProps extends ViewProps {
  /** `blur` (default) keeps the layout and hides text and pictures; `blank` records an empty box. */
  mode?: "blur" | "blank";
}

/**
 * Hides what is inside it from session replay: `<TracewayMask><Text>{cardNumber}</Text></TracewayMask>`. It is a
 * `View` that carries the marker the Android and iOS recorders look for, as its `testID` and its `nativeID`, and
 * that React Native keeps as the native parent of its children. A `testID` or `nativeID` passed here is replaced
 * by the marker. The taps on what it wraps are recorded without their text.
 *
 * The marker alone, `testID="traceway-mask"` (or `"traceway-blank"`), masks the element that carries it: a
 * `Text`, an `Image`, a `TextInput`. On a `View` it does not reach the children, because React Native mounts the
 * children of a plain `View` beside it, not inside it; that is what this component is for.
 */
export function TracewayMask({
  mode = "blur",
  children,
  ...props
}: TracewayMaskProps): React.ReactElement {
  return (
    <View
      {...props}
      // Without this React Native mounts the children beside the view, outside the mask.
      collapsable={false}
      testID={mode === "blank" ? TRACEWAY_BLANK : TRACEWAY_MASK}
      nativeID={mode === "blank" ? TRACEWAY_BLANK : TRACEWAY_MASK}
    >
      {children}
    </View>
  );
}
