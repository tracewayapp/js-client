import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webpack from "webpack";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { extractDebugIdFromSource, isValidDebugId } from "./debug-id";
import { TracewayDebugIdsWebpackPlugin } from "./webpack";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "traceway-debugid-wp-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function runWebpack(config: webpack.Configuration): Promise<webpack.Stats> {
  return new Promise((resolve, reject) => {
    webpack(config, (err, stats) => {
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toString({ errors: true })));
      }
      resolve(stats!);
    });
  });
}

async function buildFixture(code: string) {
  const entry = join(dir, "entry.js");
  await writeFile(entry, code);
  const outDir = join(dir, "out");
  await runWebpack({
    mode: "production",
    entry,
    devtool: "source-map",
    output: { path: outDir, filename: "main.js" },
    plugins: [new TracewayDebugIdsWebpackPlugin()],
  });
  return {
    code: await readFile(join(outDir, "main.js"), "utf8"),
    map: JSON.parse(await readFile(join(outDir, "main.js.map"), "utf8")),
  };
}

describe("TracewayDebugIdsWebpackPlugin", () => {
  it("injects the runtime snippet, comment and map field with matching ids", async () => {
    const { code, map } = await buildFixture(
      "export function boom() { throw new Error('x'); }\nconsole.log(boom);\n",
    );

    const runtimeId = extractDebugIdFromSource(code);
    expect(runtimeId).toBeDefined();
    expect(isValidDebugId(runtimeId!)).toBe(true);

    expect(code).toContain("_tracewayDebugIds");
    expect(code).toContain(`//# debugId=${runtimeId}`);
    expect(map.debugId).toBe(runtimeId);
    expect(map.debug_id).toBe(runtimeId);
  });

  it("keeps source maps pointing at original sources", async () => {
    const { map } = await buildFixture(
      "export function boom() { throw new Error('x'); }\nconsole.log(boom);\n",
    );
    expect(map.sources.some((s: string) => s.includes("entry.js"))).toBe(true);
    expect(map.mappings.length).toBeGreaterThan(0);
  });

  it("handles asset.info.related.sourceMap as string[]", () => {
    const assets = new Map<
      string,
      { name: string; code: string; info?: { related?: { sourceMap?: string | string[] } } }
    >([
      [
        "app.js",
        {
          name: "app.js",
          code: "console.log(1);\n",
          info: { related: { sourceMap: ["app.js.map", "app.alt.map"] } },
        },
      ],
      ["app.js.map", { name: "app.js.map", code: '{"version":3,"mappings":""}' }],
      ["app.alt.map", { name: "app.alt.map", code: '{"version":3,"mappings":""}' }],
    ]);

    const stages: Array<{ stage: number; fn: () => void }> = [];
    const compilation = {
      hooks: {
        processAssets: {
          tap(opts: { name: string; stage: number }, fn: () => void) {
            stages.push({ stage: opts.stage, fn });
          },
        },
      },
      getAssets: () =>
        [...assets.values()].map((a) => ({
          name: a.name,
          info: a.info,
          source: { source: () => a.code },
        })),
      getAsset: (name: string) => {
        const a = assets.get(name);
        return a
          ? { name: a.name, info: a.info, source: { source: () => a.code } }
          : undefined;
      },
      updateAsset: (name: string, src: { source(): string }) => {
        const prev = assets.get(name)!;
        assets.set(name, { ...prev, code: src.source() });
      },
    };

    const compiler = {
      webpack: {
        Compilation: {
          PROCESS_ASSETS_STAGE_ADDITIONS: -100,
          PROCESS_ASSETS_STAGE_OPTIMIZE_TRANSFER: 3000,
        },
        sources: {
          RawSource: class {
            constructor(private readonly c: string) {}
            source() {
              return this.c;
            }
          },
          ReplaceSource: class {
            private c: string;
            constructor(src: { source(): string }) {
              this.c = src.source();
            }
            insert(pos: number, content: string) {
              this.c = this.c.slice(0, pos) + content + this.c.slice(pos);
            }
            source() {
              return this.c;
            }
          },
        },
      },
      hooks: {
        thisCompilation: {
          tap(_name: string, fn: (c: typeof compilation) => void) {
            fn(compilation);
          },
        },
      },
    };

    new TracewayDebugIdsWebpackPlugin().apply(compiler);
    stages.sort((a, b) => a.stage - b.stage).forEach((s) => s.fn());

    const jsId = extractDebugIdFromSource(assets.get("app.js")!.code);
    expect(jsId).toBeDefined();
    expect(JSON.parse(assets.get("app.js.map")!.code).debugId).toBe(jsId);
    expect(JSON.parse(assets.get("app.alt.map")!.code).debugId).toBe(jsId);
  });

  it("matches an existing debugId already present in the source map", async () => {
    const EXISTING_ID = "11111111-2222-4333-8444-555555555555";
    const entry = join(dir, "entry-existing.js");
    await writeFile(entry, "export function run() { return 42; }\nconsole.log(run());\n");
    const outDir = join(dir, "out-existing");

    const preSeedMapPlugin = {
      apply(compiler: webpack.Compiler) {
        compiler.hooks.thisCompilation.tap("PreSeedMapDebugId", (compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: "PreSeedMapDebugId",
              stage: webpack.Compilation.PROCESS_ASSETS_STAGE_DEV_TOOLING + 1,
            },
            () => {
              const mapAsset = compilation.getAsset("main.js.map");
              if (!mapAsset) return;
              const parsed = JSON.parse(mapAsset.source.source().toString());
              parsed.debugId = EXISTING_ID;
              compilation.updateAsset(
                "main.js.map",
                new compiler.webpack.sources.RawSource(JSON.stringify(parsed)),
              );
            },
          );
        });
      },
    };

    await runWebpack({
      mode: "production",
      entry,
      devtool: "source-map",
      output: { path: outDir, filename: "main.js" },
      plugins: [new TracewayDebugIdsWebpackPlugin(), preSeedMapPlugin],
    });

    const code = await readFile(join(outDir, "main.js"), "utf8");
    const map = JSON.parse(await readFile(join(outDir, "main.js.map"), "utf8"));
    expect(map.debugId).toBe(EXISTING_ID);
    expect(extractDebugIdFromSource(code)).toBe(EXISTING_ID);
    expect(code).toContain(`//# debugId=${EXISTING_ID}`);
    expect(code).toContain(`traceway-dbid-${EXISTING_ID}`);
  });
});
