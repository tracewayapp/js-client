// The order of the variants inside a block: a deterministic shuffle from the plan's seed, the scenario, the device
// class and the block (shared by plan.mjs on a workstation and ci.mjs on a runner).
import { makeRng } from "../../app/src/rng.ts";

export function orderFor(seed, scenario, device, block, variants) {
  let h = 2166136261;
  for (const c of `${scenario}|${device}|${block}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const rnd = makeRng((seed ^ h) >>> 0);
  const a = [...variants];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
