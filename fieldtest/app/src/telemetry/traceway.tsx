/**
 * The SDK build's Telemetry: `@tracewayapp/react` installed from the packed 2.1.0 tarballs, started the way the
 * README tells a React customer to, with the options of the variant (03-MEASUREMENT.md §1.1).
 */
import type { ReactNode } from "react";
import {
  TracewayProvider,
  captureException,
  captureMessage,
  currentSessionId,
  metric,
  track,
  type TracewayFrontendOptions,
} from "@tracewayapp/react";
import type { Telemetry } from "./types";
import { settings, type LaunchSettings } from "../settings";
import { marker } from "../markers";

export function optionsFor(s: LaunchSettings): TracewayFrontendOptions {
  const common: TracewayFrontendOptions = {
    version: "fieldtest-2.1.0",
    environment: "fieldtest",
    attributes: {
      "fm.run": s.run,
      "fm.variant": s.variant,
      "fm.scenario": s.scenario,
      "fm.target": s.target,
      "fm.campaign": s.campaign,
    },
    remoteConfig: s.remote,
    debug: s.evidence,
  };
  switch (s.variant) {
    case "core":
      return { ...common, sessionRecording: false };
    case "buffer":
      return common;
    case "stream":
      return { ...common, recordAllSessions: true };
    case "stream-img":
      return { ...common, recordAllSessions: true, collection: { replay: { images: "always" } } as TracewayFrontendOptions["collection"] };
    case "stream-noimg":
      return { ...common, recordAllSessions: true, collection: { replay: { images: "off" } } as TracewayFrontendOptions["collection"] };
  }
}

/** `FM_SESSION <id>` once the SDK has a session, and again if it changes. */
function watchSession(): void {
  let last: string | null = null;
  let tries = 0;
  const poll = () => {
    const id = currentSessionId();
    if (id && id !== last) {
      last = id;
      marker(`FM_SESSION ${id}`);
    }
    tries += 1;
    setTimeout(poll, tries < 120 ? 500 : 5000);
  };
  setTimeout(poll, 0);
}

let started = false;
function Root({ router, children }: { router: object; children: ReactNode }) {
  if (!started) {
    started = true;
    watchSession();
  }
  return (
    <TracewayProvider token={settings.token} baseUrl={settings.baseUrl} options={optionsFor(settings)} router={router}>
      {children}
    </TracewayProvider>
  );
}

const wrap = (base: string, sdkClass: string) =>
  function Wrapper({ children, className }: { children: ReactNode; className?: string }) {
    return <div className={`${base} ${sdkClass}${className ? ` ${className}` : ""}`}>{children}</div>;
  };

export const T: Telemetry = {
  name: "traceway",
  Root,
  screen: () => {
    // The SDK records navigation from the router itself; nothing to add.
  },
  track: (name, attributes) => track(name, attributes),
  metric: (name, value, dims) => metric(name, value, dims),
  captureException: (error) => captureException(error),
  captureMessage: (message) => captureMessage(message),
  sessionId: () => currentSessionId(),
  Mask: wrap("fm-mask", "traceway-mask"),
  Blank: wrap("fm-blank", "traceway-blank"),
  markerMaskClass: "traceway-mask",
  fetch: (input, init) => window.fetch(input, init),
};
