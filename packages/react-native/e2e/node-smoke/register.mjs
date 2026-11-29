// Makes `react-native` resolve to the stand-in next to this file, for `import` and `require` alike, in the
// process that loads the built SDK.
import { registerHooks } from "node:module";

const stub = new URL("./react-native.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
