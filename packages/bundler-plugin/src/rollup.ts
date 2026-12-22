import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import MagicString from "magic-string";

import {
  addDebugIdComment,
  addDebugIdToMap,
  extractDebugIdFromMap,
  extractDebugIdFromSource,
  getDebugIdSnippet,
  getInjectionOffset,
  hasDebugIdComment,
  replaceDebugIdInSource,
  stringToDebugId,
} from "./debug-id";

interface OutputChunkLike {
  type: string;
  code?: string;
  sourcemapFileName?: string | null;
}

interface OutputOptionsLike {
  dir?: string;
  file?: string;
}

export interface TracewayDebugIdPlugin {
  name: string;
  renderChunk(
    code: string,
    chunk: { fileName: string },
  ): { code: string; map: ReturnType<MagicString["generateMap"]> } | null;
  writeBundle(
    options: OutputOptionsLike,
    bundle: Record<string, OutputChunkLike>,
  ): Promise<void>;
}

const JS_FILE_RE = /\.(js|mjs|cjs)$/;

export function tracewayDebugIds(): TracewayDebugIdPlugin {
  return {
    name: "traceway-debug-ids",

    renderChunk(code, chunk) {
      if (!JS_FILE_RE.test(chunk.fileName.replace(/[?#].*$/, ""))) {
        return null;
      }
      if (code.includes("_tracewayDebugIdIdentifier")) {
        return null;
      }
      const debugId = extractDebugIdFromSource(code) ?? stringToDebugId(code);
      const ms = new MagicString(code);
      ms.appendLeft(getInjectionOffset(code), getDebugIdSnippet(debugId));
      return { code: ms.toString(), map: ms.generateMap({ hires: "boundary" }) };
    },

    async writeBundle(options, bundle) {
      const dir =
        options.dir ?? (options.file ? dirname(options.file) : undefined);
      if (!dir) {
        return;
      }
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk" || !JS_FILE_RE.test(fileName)) {
          continue;
        }
        let debugId = extractDebugIdFromSource(output.code ?? "");
        if (!debugId) {
          continue;
        }

        const filePath = join(dir, fileName);
        let code: string;
        try {
          code = await readFile(filePath, "utf8");
        } catch {
          continue;
        }

        const mapFileName = output.sourcemapFileName ?? fileName + ".map";
        const mapPath = join(dir, mapFileName);
        let mapJson: string | undefined;
        try {
          mapJson = await readFile(mapPath, "utf8");
        } catch {
          mapJson = undefined;
        }

        let codeChanged = false;
        if (mapJson !== undefined) {
          const mapDebugId = extractDebugIdFromMap(mapJson);
          if (mapDebugId && mapDebugId !== debugId) {
            code = replaceDebugIdInSource(code, debugId, mapDebugId);
            debugId = mapDebugId;
            codeChanged = true;
          }
        }

        if (!hasDebugIdComment(code)) {
          code = addDebugIdComment(code, debugId);
          codeChanged = true;
        }

        if (codeChanged) {
          await writeFile(filePath, code);
        }

        if (mapJson !== undefined) {
          try {
            const patched = addDebugIdToMap(mapJson, debugId);
            if (patched !== mapJson) {
              await writeFile(mapPath, patched);
            }
          } catch {
            // Malformed source map JSON: leave untouched rather than aborting the build.
          }
        }
      }
    },
  };
}
