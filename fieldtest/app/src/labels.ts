/**
 * The fixed UI texts, from shared/labels.json (copied verbatim into src/labels.json; test/labels.test.mjs keeps the
 * copy identical). The journey's checkpoints expect these exact strings on screen.
 */
import labels from "./labels.json";

export const L = labels;

/** Fills `{name}` placeholders: fill("Qty {n}", { n: 6 }) -> "Qty 6". */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
