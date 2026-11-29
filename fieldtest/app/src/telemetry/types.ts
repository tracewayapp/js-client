import type { ComponentType, ReactNode } from "react";

/**
 * The one seam between Fieldmart and the SDK (02-APP-SPEC.md §1.5). The off build links `none.ts`, which has no
 * import of the SDK; the SDK build links `traceway.tsx`. A Vite alias (`@telemetry`) chooses one.
 */
export interface Telemetry {
  readonly name: "none" | "traceway";
  /** Wraps the app; starts the SDK (in the SDK build) with the app's router. */
  Root: ComponentType<{ router: object; children: ReactNode }>;
  /** A screen became visible. */
  screen(name: string, path: string): void;
  /** A custom event. */
  track(name: string, attributes: Record<string, string | number | boolean>): void;
  /** A custom metric observation. */
  metric(name: string, value: number, dims?: Record<string, string | number | boolean>): void;
  captureException(error: unknown): void;
  captureMessage(message: string): void;
  /** The SDK's session id, or null. */
  sessionId(): string | null;
  /** The mask wrapper: its content's text is hidden and its media blocked in a replay. */
  Mask: ComponentType<{ children: ReactNode; className?: string }>;
  /** The blank wrapper: its content is recorded as an empty box. */
  Blank: ComponentType<{ children: ReactNode; className?: string }>;
  /** The marker form of masking, put on an element directly (the Loyalty number). Empty without the SDK. */
  markerMaskClass: string;
  /** The HTTP client hook. In the browser the SDK instruments `window.fetch` itself, so this only calls it. */
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
