import { defineConfig } from "tsup";
import { reactNativeSerialize, swapsSerializer } from "./build-plugins";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ["react", "react-native"],
  esbuildPlugins: [
    {
      name: "react-native-otlp-serialize",
      setup(build) {
        build.onResolve({ filter: /otlp-serialize\.js$/ }, (args) =>
          swapsSerializer(args.path, args.importer)
            ? { path: reactNativeSerialize }
            : undefined,
        );
      },
    },
  ],
});
