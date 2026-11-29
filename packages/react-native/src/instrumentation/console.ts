import { consoleText, guarded } from "@tracewayapp/core";

export type ConsoleLevel = "debug" | "info" | "warn" | "error";

const METHODS: Array<{ name: "debug" | "log" | "info" | "warn" | "error"; level: ConsoleLevel }> = [
  { name: "debug", level: "debug" },
  { name: "log", level: "info" },
  { name: "info", level: "info" },
  { name: "warn", level: "warn" },
  { name: "error", level: "error" },
];

/**
 * Reports every `console.debug/log/info/warn/error` line to `record`, then calls the method that was there
 * (React Native's own, LogBox's or another library's) with the same arguments. The text is made by `consoleText`,
 * which never throws, never runs the app's getters and stops at a size. Returns what takes the wrappers off.
 */
export function installConsoleCapture(
  record: (level: ConsoleLevel, message: string) => void,
): () => void {
  if (typeof console === "undefined") return () => {};
  const target = console as unknown as Record<string, unknown>;
  const undo: Array<() => void> = [];
  for (const { name, level } of METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    let active = true;
    // Its own line would be reported again from inside `record` when that logs.
    let reporting = false;
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      if (active && !reporting) {
        reporting = true;
        try {
          guarded("console", () => record(level, consoleText(args)));
        } finally {
          reporting = false;
        }
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    target[name] = wrapper;
    undo.push(() => {
      active = false;
      if (target[name] === wrapper) target[name] = original;
    });
  }
  return () => undo.forEach((step) => step());
}
