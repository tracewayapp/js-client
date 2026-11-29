import path from "node:path";

const FRONTEND_SRC = `${path.sep}frontend${path.sep}src${path.sep}`;
const SERIALIZE = /(?:^|\/)otlp-serialize\.js$/;

/** React Native's serializer, which stands in for the browser SDK's in the pipeline both share. */
export const reactNativeSerialize = path.resolve(
  __dirname,
  "src/otel/otlp-serialize.ts",
);

/**
 * `packages/frontend/src/persistence/otlp-serialize.ts` turns records into OTLP JSON with the browser's encoder.
 * Wherever the shared pipeline imports it, React Native builds its own module in: the same two functions without
 * `TextDecoder` and without the transformer's protobuf half. One rule for the bundler (esbuild) and the tests
 * (Vite), so both run what is published.
 */
export function swapsSerializer(source: string, importer: string | undefined): boolean {
  return SERIALIZE.test(source) && !!importer && importer.includes(FRONTEND_SRC);
}
