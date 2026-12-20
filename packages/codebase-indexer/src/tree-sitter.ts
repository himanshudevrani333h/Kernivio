import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import runtime from "@vscode/tree-sitter-wasm";
import type { Declaration, SymbolProvider } from "./index.js";

const kinds = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "method_definition",
  "function_declaration",
  "generator_function_declaration",
  "interface_declaration",
  "method_signature",
  "enum_declaration",
  "type_alias_declaration",
  "variable_declarator",
]);

async function loadGrammar() {
  await runtime.Parser.init();
  const wasm = import.meta.url.endsWith("/search-worker.mjs")
    ? fileURLToPath(new URL("./tree-sitter-typescript.wasm", import.meta.url))
    : createRequire(import.meta.url).resolve(
        "@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm",
      );
  return runtime.Language.load(wasm);
}

let grammar: ReturnType<typeof loadGrammar> | undefined;

// Keep synchronous parsing out of the editor host.
export const typescriptDeclarations: SymbolProvider = async (
  { path, text },
  signal,
) => {
  signal.throwIfAborted();
  if (!/\.[cm]?ts$/i.test(path) || Buffer.byteLength(text) > 256 * 1024)
    return [];
  const language = await (grammar ??= loadGrammar());
  signal.throwIfAborted();
  const parser = new runtime.Parser();
  try {
    parser.setLanguage(language);
    const tree = parser.parse(text);
    if (!tree) return [];
    try {
      const root = tree.rootNode;
      if (root.hasError || root.endIndex !== text.length) return [];
      const records: Declaration[] = [];
      const pending = [root];
      let visited = 0;
      while (pending.length) {
        signal.throwIfAborted();
        const node = pending.pop()!;
        if (++visited + pending.length + node.namedChildCount > 50000)
          return [];
        if (kinds.has(node.type)) {
          const name = node.childForFieldName("name");
          if (
            name &&
            ["identifier", "type_identifier", "property_identifier"].includes(
              name.type,
            )
          ) {
            if (records.length >= 512) return [];
            // This WASM binding reports JS string indices, including astral pairs.
            records.push({
              name: text.slice(name.startIndex, name.endIndex),
              nameStart: name.startIndex,
              start: node.startIndex,
              end: node.endIndex,
            });
          }
        }
        for (let i = node.namedChildCount - 1; i >= 0; i--) {
          const child = node.namedChild(i);
          if (child) pending.push(child);
        }
      }
      return records;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
};
