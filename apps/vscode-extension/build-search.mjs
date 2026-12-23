import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
const resolve = createRequire(import.meta.url).resolve;
const parser = createRequire(resolve("@kernivio/codebase-indexer")).resolve(
  "@vscode/tree-sitter-wasm",
);
const dir = dirname(parser);
export async function buildSearch() {
  const result = await build({
    metafile: true,
    entryPoints: ["src/search-worker.ts"],
    platform: "node",
    format: "esm",
    target: "node20",
    bundle: true,
    outfile: "dist/search-worker.mjs",
    banner: {
      js: 'import {createRequire as nodeRequire} from "node:module"; const require=nodeRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "local-wasm",
        setup(build) {
          build.onResolve({ filter: /^@vscode\/tree-sitter-wasm$/ }, () => ({
            path: "./tree-sitter.cjs",
            external: true,
          }));
        },
      },
    ],
  });
  await copyFile(parser, "dist/tree-sitter.cjs");
  for (const file of ["tree-sitter.wasm", "tree-sitter-typescript.wasm"])
    await copyFile(join(dir, file), join("dist", file));
  return result;
}
