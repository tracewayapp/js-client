/**
 * Launch settings (02-APP-SPEC.md §6), read once before anything else runs.
 * The driver supplies fmToken in the page context. Manual URLs still work, but the
 * first HTTP request can contain the token. Use disposable test values only.
 * `fmTarget` and `fmCampaign` are additions of the browser build: they fill the `fm.target` and `fm.campaign`
 * attributes the spec asks for, which have no launch setting of their own.
 */
export type Variant = "core" | "buffer" | "stream" | "stream-img" | "stream-noimg";

export interface LaunchSettings {
  run: string;
  variant: Variant;
  scenario: string;
  baseUrl: string;
  fixtures: string;
  token: string;
  evidence: boolean;
  chart: "canvas" | "svg";
  remote: boolean;
  autopilot: boolean;
  target: string;
  campaign: string;
}

const VARIANTS: readonly Variant[] = ["core", "buffer", "stream", "stream-img", "stream-noimg"];

declare global {
  interface Window {
    __fmLaunchToken?: string;
  }
}

function read(): LaunchSettings {
  const injected = typeof window !== "undefined" ? window.__fmLaunchToken : undefined;
  if (injected !== undefined) delete window.__fmLaunchToken;
  const q = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  // Keep the launch value out of the router, session attributes and replay.
  if (q.has("fmToken")) {
    const url = new URL(location.href);
    url.searchParams.delete("fmToken");
    history.replaceState(history.state, "", url);
  }
  const id = (v: string | null, fallback: string) => (v && /^[A-Za-z0-9._-]+$/.test(v) ? v : fallback);
  const variant = q.get("fmVariant") as Variant | null;
  return {
    run: id(q.get("fmRun"), "manual"),
    variant: variant && VARIANTS.includes(variant) ? variant : "core",
    scenario: id(q.get("fmScenario"), "none"),
    baseUrl: (q.get("fmBaseUrl") || "http://127.0.0.1:18190").replace(/\/+$/, ""),
    fixtures: (q.get("fmFixtures") || "http://127.0.0.1:18190/fx").replace(/\/+$/, ""),
    token: injected || q.get("fmToken") || "shop-dev-token",
    evidence: q.get("fmEvidence") === "1",
    chart: q.get("fmChart") === "svg" ? "svg" : "canvas",
    remote: q.get("fmRemote") === "1",
    autopilot: q.get("fmAutopilot") === "1",
    target: (q.get("fmTarget") || "web").slice(0, 80),
    campaign: id(q.get("fmCampaign"), "none"),
  };
}

export const settings: LaunchSettings = read();

declare const __FM_BUILD__: "off" | "sdk";
declare const __FM_BUILD_ID__: string;
export const BUILD: "off" | "sdk" = __FM_BUILD__;
export const BUILD_ID: string = __FM_BUILD_ID__;
