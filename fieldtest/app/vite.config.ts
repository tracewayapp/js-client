import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

function gitCommit(): string {
  // A CI build takes the SDK from another checkout (fieldtest.yml, input sdk_ref), which names its commit.
  if (process.env.FM_SDK_COMMIT) return process.env.FM_SDK_COMMIT;
  try {
    const sha = execSync("git rev-parse --short HEAD", { cwd: here("."), encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain -- ../../packages", { cwd: here("."), encoding: "utf8" }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

/**
 * Which chunk a module goes to in the SDK build. The SDK's own code and every package only the SDK pulls in get
 * their own chunks, so a profile can be split by script URL (03-MEASUREMENT.md §3.1 attribution run).
 */
function chunkOf(id: string): string | undefined {
  const m = id.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  if (!m) return id.includes("/src/") ? "app" : undefined;
  const pkg = m[1]!;
  if (pkg.startsWith("@tracewayapp/") || pkg === "fflate" || pkg === "web-vitals") return "sdk-traceway";
  if (pkg.startsWith("@rrweb/") || pkg === "rrweb" || pkg === "rrweb-snapshot" || pkg === "rrdom" || pkg === "mitt" || pkg === "base64-arraybuffer")
    return "sdk-rrweb";
  if (pkg.startsWith("@opentelemetry/")) {
    // The SDK imports resource timing lazily; keep it lazy instead of merging it into the eager otel chunk.
    if (id.includes("/browser-instrumentation/dist/resource-timing/")) return "sdk-otel-lazy";
    return "sdk-otel";
  }
  return "vendor";
}

export default defineConfig(({ mode }) => {
  const sdk = mode === "sdk";
  return {
    plugins: [react()],
    resolve: {
      alias: {
        "@telemetry": here(sdk ? "src/telemetry/traceway.tsx" : "src/telemetry/none.ts"),
      },
      dedupe: ["react", "react-dom"],
    },
    define: {
      __FM_BUILD__: JSON.stringify(sdk ? "sdk" : "off"),
      __FM_BUILD_ID__: JSON.stringify(`${sdk ? "sdk" : "off"}-${gitCommit()}-${new Date().toISOString()}`),
    },
    build: {
      outDir: sdk ? "dist-sdk" : "dist-off",
      emptyOutDir: true,
      sourcemap: true,
      target: "es2020",
      chunkSizeWarningLimit: 4000,
      reportCompressedSize: false,
      rollupOptions: {
        output: {
          manualChunks: (id) => chunkOf(id),
        },
      },
    },
  };
});
