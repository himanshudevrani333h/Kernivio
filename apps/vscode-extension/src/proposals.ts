import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { ChatError, replacement } from "@kernivio/chat-engine";
import { bounded, checkFile, target, trusted } from "./context";

export class Proposals implements vscode.TextDocumentContentProvider {
  private readonly previews = new Map<string, string>();
  provideTextDocumentContent(uri: vscode.Uri) {
    return this.previews.get(uri.toString());
  }
  async review(
    snapshot: ReturnType<typeof target>,
    raw: string,
    truncated: boolean,
    literal = false,
  ) {
    const { doc, range, version } = snapshot;
    const valid = () => trusted() && !doc.isClosed && doc.version === version;
    if (!valid()) throw new ChatError("Document changed. Generate a new edit.");
    const source = bounded(doc, range);
    const newline = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    let code = replacement(raw, truncated, literal).replaceAll("\n", newline);
    if (source.endsWith(newline) && !code.endsWith(newline)) code += newline;
    if (source === code) throw new ChatError("The model proposed no changes.");
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 2_000_000)
      throw new ChatError("Document too large for an inline diff.");
    const original = doc.getText();
    const proposed =
      original.slice(0, doc.offsetAt(range.start)) +
      code +
      original.slice(doc.offsetAt(range.end));
    const id = randomUUID();
    const left = vscode.Uri.parse("kernivio-diff:/" + id + "/original");
    const right = vscode.Uri.parse("kernivio-diff:/" + id + "/proposal");
    this.previews.set(left.toString(), original);
    this.previews.set(right.toString(), proposed);
    try {
      await vscode.commands.executeCommand(
        "vscode.diff",
        left,
        right,
        "Kernivio: Original ↔ Proposed",
        { preview: true, selection: range },
      );
      const choice = await vscode.window.showQuickPick(
        ["Reject edit", "Apply selection edit"],
        {
          title: "Review the diff before applying. Esc rejects.",
          ignoreFocusOut: true,
        },
      );
      if (choice !== "Apply selection edit") return false;
      await checkFile(doc);
      if (!valid())
        throw new ChatError("Document changed. Proposal discarded.");
      const editor = await vscode.window.showTextDocument(doc, {
        preserveFocus: false,
      });
      if (!valid() || editor.document !== doc || doc.getText(range) !== source)
        throw new ChatError("Document changed. Proposal discarded.");
      if (!(await editor.edit((builder) => builder.replace(range, code))))
        throw new ChatError("Edit conflict. Nothing applied.");
      return true;
    } finally {
      this.previews.delete(left.toString());
      this.previews.delete(right.toString());
      const tabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter(
          (tab) =>
            tab.input instanceof vscode.TabInputTextDiff &&
            tab.input.original.toString() === left.toString(),
        );
      if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
    }
  }
}
