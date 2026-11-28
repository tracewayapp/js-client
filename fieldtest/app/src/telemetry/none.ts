/**
 * The off build's Telemetry: no SDK, nothing imported from it. Same DOM shape as the SDK build (the wrappers are
 * the same elements), without the SDK's class names.
 */
import { createElement, Fragment, type ReactNode } from "react";
import type { Telemetry } from "./types";

const wrap = (base: string) =>
  function Wrapper({ children, className }: { children: ReactNode; className?: string }) {
    return createElement("div", { className: className ? `${base} ${className}` : base }, children);
  };

export const T: Telemetry = {
  name: "none",
  Root: ({ children }) => createElement(Fragment, null, children),
  screen: () => {},
  track: () => {},
  metric: () => {},
  captureException: () => {},
  captureMessage: () => {},
  sessionId: () => null,
  Mask: wrap("fm-mask"),
  Blank: wrap("fm-blank"),
  markerMaskClass: "",
  fetch: (input, init) => window.fetch(input, init),
};
