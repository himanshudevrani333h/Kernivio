import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { build as buildUi } from "vite";
import { buildSearch } from "./build-search.mjs";
import { checkParser, renderNotices, verifyBundle } from "./notices.mjs";

function verifyNode(output, result) {
  const files = Object.values(result.metafile.outputs);
  if (files.length !== 1) throw Error("Unexpected esbuild output count");
  verifyBundle(
    output,
    Object.entries(files[0].inputs)
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([id]) => id),
  );
}

const ui = await buildUi();
const chunks = [ui]
  .flat()
  .flatMap((result) => result.output)
  .filter((file) => file.type === "chunk");
if (chunks.length !== 1 || chunks[0].fileName !== "status.js")
  throw Error("Review webview output files");
verifyBundle(
  "ui/status.js",
  Object.entries(chunks[0].modules)
    .filter(([, mod]) => mod.renderedLength > 0)
    .map(([id]) => id),
);

verifyNode(
  "extension.js",
  await build({
    entryPoints: ["src/extension.ts"],
    bundle: true,
    platform: "node",
    target: "node20",
    external: ["vscode"],
    outfile: "dist/extension.js",
    metafile: true,
  }),
);
verifyNode("search-worker.mjs", await buildSearch());
checkParser((file) => readFileSync("dist/" + file));
for (const [file, notice] of Object.entries(renderNotices()))
  writeFileSync("dist/" + file, notice);
