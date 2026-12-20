import { parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import {
  watchLexicalIndex,
  matchingLine,
  reconcileSymbols,
  workspaceFiles,
  type SymbolProvider,
} from "@kernivio/codebase-indexer";
import { typescriptDeclarations } from "@kernivio/codebase-indexer/dist/tree-sitter.js";
import { Ollama, InferenceError } from "@kernivio/inference-core";
import type { SearchRequest, Result } from "./search";

const port = parentPort!;
const { paths, mode }: SearchRequest = workerData;
const controller = new AbortController();
const editor: SymbolProvider = async (file) =>
  new Promise((resolve) => {
    port.once("message", resolve);
    port.postMessage({ kind: "editor", file });
  });
const ollama = new Ollama();
async function run() {
  const index = await watchLexicalIndex(
    paths,
    controller.signal,
    () => {
      controller.abort();
      port.postMessage({ kind: "error", reason: "index" });
    },
    mode === "hybrid" ? ollama.embed.bind(ollama) : undefined,
  );
  try {
    const read = await workspaceFiles(paths);
    let request: SearchRequest = workerData;
    for (;;) {
      const results: Result[] = [];
      const { query, mode } = request;
      const hits =
        mode === "symbols"
          ? await index.symbols(
              query,
              reconcileSymbols(editor, typescriptDeclarations),
            )
          : await index.search(query);
      for (const hit of hits) {
        const text = await read(hit.root, hit.path);
        const digest = index.revision(hit);
        if (
          text === undefined ||
          !digest ||
          createHash("sha256").update(text).digest("hex") !== digest
        )
          continue;
        const symbol = "qualifiedName" in hit;
        if (symbol && !text.startsWith(hit.name, hit.nameStart)) continue;
        results.push({
          root: hit.root,
          path: hit.path,
          label: symbol ? hit.qualifiedName : hit.path,
          offset: symbol ? hit.nameStart : 0,
          line: symbol
            ? 1
            : hit.matches
              ? matchingLine(text, query)
              : (hit.line ?? 1),
          digest,
        });
      }
      controller.signal.throwIfAborted();
      port.postMessage({ kind: "done", results });
      if (mode === "hybrid") return;
      request = await new Promise((resolve) => port.once("message", resolve));
    }
  } finally {
    index.dispose();
  }
}
run().catch((error) =>
  port.postMessage({
    kind: "error",
    reason: error instanceof InferenceError ? "model" : "index",
  }),
);
