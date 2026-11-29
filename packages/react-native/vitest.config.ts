import path from "node:path";
import { defineProject } from "vitest/config";
import { reactNativeSerialize, swapsSerializer } from "./build-plugins";

export default defineProject({
  plugins: [
    {
      name: "react-native-otlp-serialize",
      enforce: "pre",
      resolveId(source, importer) {
        return swapsSerializer(source, importer) ? reactNativeSerialize : null;
      },
    },
  ],
  resolve: {
    alias: {
      // A peer dependency the test run does not install: the tests get the few APIs the SDK takes from it.
      "react-native": path.resolve(__dirname, "test/react-native-stub.ts"),
    },
  },
  test: {
    name: "react-native",
    environment: "node",
  },
});
