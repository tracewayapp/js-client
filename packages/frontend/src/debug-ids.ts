const FRAME_PATTERNS = [
  /^\s+at\s+.+?\s+\((.+):\d+:\d+\)$/,
  /^\s+at\s+(.+):\d+:\d+$/,
  /^(?:.*@)?(.+):\d+:\d+$/,
];

function filenameFromStack(stack: string): string | undefined {
  for (const line of stack.split("\n")) {
    for (const pattern of FRAME_PATTERNS) {
      const match = line.match(pattern);
      if (match) return match[1].replace(/[?#].*$/, "").split("/").pop();
    }
  }
  return undefined;
}

function isRegistry(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null;
}

let cachedKeyCount = -1;
let cachedMap: Record<string, string> = {};

/**
 * Builds a filename → debugId map from the registries that
 * `@tracewayapp/bundler-plugin` (or Sentry's bundler plugins) inject into
 * bundles. Each registry key is the stack of a synthetic error thrown at the
 * top of a bundle, so its first frame points at the bundle's own runtime URL.
 */
export function collectDebugIds(): Record<string, string> | undefined {
  const g = globalThis as Record<string, unknown>;
  const registries = [g._tracewayDebugIds, g._sentryDebugIds].filter(isRegistry);
  if (!registries.length) return undefined;

  let keyCount = 0;
  for (const r of registries) keyCount += Object.keys(r).length;
  if (keyCount !== cachedKeyCount) {
    const map: Record<string, string> = {};
    for (const r of registries) {
      for (const [k, v] of Object.entries(r)) {
        const f = filenameFromStack(k);
        if (f && !(f in map)) map[f] = String(v);
      }
    }
    cachedKeyCount = keyCount;
    cachedMap = map;
  }

  return Object.keys(cachedMap).length ? cachedMap : undefined;
}

export function debugIdsForStackTrace(
  stackTrace: string,
): Record<string, string> | undefined {
  const all = collectDebugIds();
  if (!all) return undefined;
  let relevant: Record<string, string> | undefined;
  for (const [f, id] of Object.entries(all)) {
    if (stackTrace.includes(f)) (relevant ??= {})[f] = id;
  }
  return relevant;
}

export function resetDebugIdCache(): void {
  cachedKeyCount = -1;
  cachedMap = {};
}
