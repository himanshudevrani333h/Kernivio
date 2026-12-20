import * as vscode from "vscode";
import { realpath } from "node:fs/promises";
import { basename, relative, isAbsolute, sep } from "node:path";
import { eligible, sensitive } from "@kernivio/autocomplete-engine";
import { ChatError, type Attachment, type Kind } from "@kernivio/chat-engine";

export function trusted() {
  return vscode.workspace.isTrusted && !vscode.env.remoteName;
}
export function safe(text: string) {
  if (!text.trim() || sensitive.test(text))
    throw new ChatError(
      "Empty or potentially sensitive text blocked. Remove credentials and try again.",
    );
  return text;
}
export async function checkFile(doc: vscode.TextDocument) {
  if (
    !trusted() ||
    doc.isClosed ||
    !["file", "untitled"].includes(doc.uri.scheme) ||
    doc.uri.authority ||
    !eligible(doc.fileName)
  )
    throw new ChatError("Choose a local, non-sensitive code document.");
  if (doc.uri.scheme === "file") {
    const actual = await realpath(doc.fileName);
    if (!eligible(actual)) throw new ChatError("Excluded file.");
    const root = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (root) {
      const path = relative(await realpath(root.uri.fsPath), actual);
      if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
        throw new ChatError("File outside workspace root.");
    }
  }
}
export function target() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) throw new ChatError("Open a code editor first.");
  const doc = editor.document;
  return { doc, version: doc.version, range: editor.selection };
}
export function bounded(doc: vscode.TextDocument, range: vscode.Range) {
  if (
    range.isEmpty ||
    doc.offsetAt(range.end) - doc.offsetAt(range.start) > 1200
  )
    throw new ChatError("Select 1 to 1,200 characters of code.");
  return safe(doc.getText(range));
}
export async function capture(kind: Kind): Promise<Attachment | undefined> {
  if (kind === "terminal") {
    const body = await vscode.window.showInputBox({
      title: "Terminal excerpt",
      prompt:
        "Paste the relevant terminal output only. Remove secrets. Nothing will execute.",
      ignoreFocusOut: true,
    });
    if (!body) return;
    if (body.length > 1200)
      throw new ChatError("Shorten the terminal excerpt to 1,200 characters.");
    return { label: "Terminal excerpt", body: safe(body) };
  }
  const { doc, version, range } = target();
  await checkFile(doc);
  let label = kind + " / " + basename(doc.fileName).slice(0, 100);
  let body: string;
  if (kind === "diagnostics") {
    const issues = vscode.languages.getDiagnostics(doc.uri).slice(0, 8);
    if (!issues.length)
      throw new ChatError("No diagnostics for this document.");
    body = safe(
      issues
        .map((d) => "Line " + (d.range.start.line + 1) + ": " + d.message)
        .join("\n")
        .slice(0, 1000),
    );
  } else {
    let selected: vscode.Range = range;
    if (kind === "file") {
      const whole = new vscode.Range(
        doc.positionAt(0),
        doc.lineAt(doc.lineCount - 1).range.end,
      );
      if (doc.offsetAt(whole.end) > 1100) {
        const offset = doc.offsetAt(range.active);
        const start = Math.max(0, offset - 550);
        selected = new vscode.Range(
          doc.positionAt(start),
          doc.positionAt(start + 1100),
        );
        label +=
          " (excerpt L" +
          (selected.start.line + 1) +
          "-" +
          (selected.end.line + 1) +
          ")";
      } else selected = whole;
    }
    if (kind === "symbol") {
      const symbols = await vscode.commands.executeCommand<
        (vscode.DocumentSymbol | vscode.SymbolInformation)[]
      >("vscode.executeDocumentSymbolProvider", doc.uri);
      const choices: { label: string; range: vscode.Range }[] = [];
      function visit(
        list: (vscode.DocumentSymbol | vscode.SymbolInformation)[],
      ) {
        for (const item of list) {
          if (choices.length >= 200) return;
          if (
            "location" in item &&
            item.location.uri.toString() !== doc.uri.toString()
          )
            continue;
          choices.push({
            label: item.name,
            range: "range" in item ? item.range : item.location.range,
          });
          if ("children" in item) visit(item.children);
        }
      }
      visit(symbols ?? []);
      if (!choices.length)
        throw new ChatError("No symbols available. Select the code instead.");
      const pick = await vscode.window.showQuickPick(choices, {
        title: "Attach a symbol from the active editor",
      });
      if (!pick) return;
      selected = pick.range;
      label += " / " + pick.label.slice(0, 60);
    }
    body = bounded(doc, selected);
  }
  if (doc.isClosed || doc.version !== version)
    throw new ChatError("Document changed. Attach it again.");
  return { label: safe(label), body };
}
