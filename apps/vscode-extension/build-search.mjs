import { build } from "esbuild";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
const resolve = createRequire(import.meta.url).resolve;
const parser = createRequire(resolve("@kernivio/codebase-indexer")).resolve(
  "@vscode/tree-sitter-wasm",
);
const dir = dirname(parser);
await build({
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
const license = await readFile(join(dir, "..", "LICENSE"), "utf8");
await writeFile(
  "dist/parser-notices.txt",
  [
    "@vscode/tree-sitter-wasm 0.3.1",
    "Tree-sitter runtime - Copyright (c) 2018-2024 Max Brunsfeld",
    "Tree-sitter TypeScript grammar - Copyright (c) 2017 Max Brunsfeld",
    "Tree-sitter JavaScript grammar - Copyright (c) 2014 Max Brunsfeld",
    license,
  ].join("\n"),
);
