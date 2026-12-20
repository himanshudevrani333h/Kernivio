import * as vscode from "vscode";
import {
  workspaceFiles,
  type Declaration,
  type SymbolProvider,
} from "@kernivio/codebase-indexer";
import { checkFile, trusted } from "./context";

type EditorSymbol = vscode.DocumentSymbol | vscode.SymbolInformation;

function offsets(doc: vscode.TextDocument, symbols: EditorSymbol[]) {
  const records: Declaration[] = [];
  if (symbols.length > 512) return [];
  const pending = [...symbols];
  let visited = 0;
  while (pending.length) {
    const item = pending.pop()!;
    visited++;
    if ("children" in item) {
      if (visited + pending.length + item.children.length > 512) return [];
      pending.push(...item.children);
    }
    if (
      "location" in item &&
      item.location.uri.toString() !== doc.uri.toString()
    )
      continue;
    const range = "range" in item ? item.range : item.location.range;
    const selection = "selectionRange" in item ? item.selectionRange : range;
    if (!range.contains(selection) || !doc.validateRange(range).isEqual(range))
      continue;
    const start = doc.offsetAt(range.start);
    const end = doc.offsetAt(range.end);
    let nameStart = doc.offsetAt(selection.start);
    if (!("selectionRange" in item)) {
      // Flat providers can return the whole declaration. Require one unambiguous name.
      if (end - start > 4096 || !item.name) continue;
      const fragment = doc.getText(range);
      const pos = fragment.indexOf(item.name);
      if (pos < 0 || pos !== fragment.lastIndexOf(item.name)) continue;
      nameStart += pos;
    }
    records.push({ name: item.name, start, end, nameStart });
  }
  return records;
}

export async function editorSymbols() {
  const folders = vscode.workspace.workspaceFolders;
  if (
    !trusted() ||
    !folders?.length ||
    folders.some((f) => f.uri.scheme !== "file" || f.uri.authority)
  )
    throw new Error("Symbol lookup requires a trusted local workspace.");
  const paths = folders.map((f) => f.uri.fsPath);
  const read = await workspaceFiles(paths);
  const active = () =>
    trusted() &&
    vscode.workspace.workspaceFolders?.length === folders.length &&
    folders.every(
      (f, i) =>
        vscode.workspace.workspaceFolders?.[i]?.uri.toString() ===
        f.uri.toString(),
    );
  const provider: SymbolProvider = async ({ root, path, text }, signal) => {
    signal.throwIfAborted();
    const folder = folders[root];
    if (!folder || !Number.isInteger(root) || !active()) return [];
    try {
      if ((await read(root, path)) !== text || !active()) return [];
      signal.throwIfAborted();
      const uri = vscode.Uri.joinPath(folder.uri, path);
      const doc = await vscode.workspace.openTextDocument(uri);
      const version = doc.version;
      const valid = () =>
        active() &&
        !doc.isClosed &&
        !doc.isDirty &&
        doc.uri.toString() === uri.toString() &&
        doc.version === version &&
        doc.getText() === text;
      await checkFile(doc);
      signal.throwIfAborted();
      if (!valid()) return [];
      const symbols = await vscode.commands.executeCommand<EditorSymbol[]>(
        "vscode.executeDocumentSymbolProvider",
        uri,
      );
      signal.throwIfAborted();
      if (!symbols?.length || !valid() || (await read(root, path)) !== text)
        return [];
      signal.throwIfAborted();
      return valid() ? offsets(doc, symbols) : [];
    } catch {
      signal.throwIfAborted();
      return [];
    }
  };
  return { paths, provider };
}
