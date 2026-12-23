import * as vscode from "vscode";
import {
  eligible,
  identifierChange,
  nextIdentifier,
  sensitive,
} from "@kernivio/autocomplete-engine";
import { conflictAt } from "@kernivio/chat-engine";
import { checkFile, trusted } from "./context";
import type { Proposals } from "./proposals";

export function registerEdits(
  context: vscode.ExtensionContext,
  proposals: Proposals,
  busy: () => boolean,
) {
  type Doc = vscode.TextDocument;
  let previous: { doc: Doc; text: string; version: number } | undefined;
  let suggestion:
    | { doc: Doc; version: number; from: string; to: string; end: number }
    | undefined;
  let running = false;
  function text(doc: Doc) {
    if (
      !trusted() ||
      !["untitled", "file"].includes(doc.uri.scheme) ||
      doc.uri.authority ||
      !eligible(doc.fileName) ||
      doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 128000
    )
      return;
    const value = doc.getText();
    if (!sensitive.test(value)) return value;
    return undefined;
  }
  function watch(editor?: vscode.TextEditor) {
    const doc = editor?.document;
    previous = undefined;
    if (!doc) return;
    const value = text(doc);
    if (value !== undefined)
      previous = { doc, text: value, version: doc.version };
  }
  function changed(event: vscode.TextDocumentChangeEvent) {
    if (!event.contentChanges.length) return;
    const doc = event.document;
    const last = suggestion;
    if (last?.doc === doc) suggestion = undefined;
    if (previous?.doc !== doc) return;
    const before = previous;
    watch(vscode.window.activeTextEditor);
    if (
      !previous ||
      previous.doc !== doc ||
      event.reason ||
      event.contentChanges.length !== 1
    )
      return;
    const change = identifierChange(before.text, previous.text);
    if (!change) return;
    if (
      last?.doc === doc &&
      last.version === before.version &&
      last.to === change.from &&
      last.end === event.contentChanges[0]!.rangeOffset
    ) {
      change.from = last.from;
    }
    if (change.from !== change.to)
      suggestion = { doc, version: doc.version, ...change };
  }
  function unavailable(message: string) {
    void vscode.window.showInformationMessage(message);
    return false;
  }
  async function propose(merge: boolean) {
    const editor = vscode.window.activeTextEditor;
    if (!trusted() || !editor || running || busy())
      return unavailable(
        "Open a trusted code editor and finish other Kernivio operations.",
      );
    running = true;
    try {
      const doc = editor.document,
        version = doc.version,
        cursor = editor.selection.active.line;
      await checkFile(doc);
      const value = text(doc);
      if (
        value === undefined ||
        version !== doc.version ||
        editor !== vscode.window.activeTextEditor
      )
        return unavailable(
          "Choose an eligible document under 128,000 characters.",
        );
      let range: vscode.Selection, code: string;
      if (merge) {
        const conflict = conflictAt(value.split(/\r?\n/), cursor);
        if (!conflict)
          return unavailable(
            "Place the cursor inside a standard two-sided Git conflict.",
          );
        range = new vscode.Selection(
          doc.lineAt(conflict.start).range.start,
          doc.lineAt(conflict.end).range.end,
        );
        const pick = await vscode.window.showQuickPick(
          ["Cancel", "Keep current", "Keep incoming", "Keep both"],
          { title: "Choose a resolution to preview" },
        );
        if (!pick || pick === "Cancel") return false;
        code =
          pick === "Keep both"
            ? conflict.both
            : pick === "Keep current"
              ? conflict.current
              : conflict.incoming;
        if (!code.trim())
          return unavailable(
            "This side is empty. Resolve the deletion manually.",
          );
      } else {
        const s = suggestion;
        if (!s || s.doc !== doc || s.version !== version)
          return unavailable("Replace one identifier in this file first.");
        const offset = nextIdentifier(value, s.from, s.end);
        if (offset === undefined)
          return unavailable("No more matching identifiers in this file.");
        range = new vscode.Selection(
          doc.positionAt(offset),
          doc.positionAt(offset + s.from.length),
        );
        code = s.to;
      }
      if (
        !trusted() ||
        doc.version !== version ||
        editor !== vscode.window.activeTextEditor
      )
        return false;
      editor.selection = range;
      editor.revealRange(range);
      return await proposals.review({ doc, range, version }, code, false, true);
    } catch {
      return unavailable(
        "Proposal discarded. Check for changes, excluded content or a conflict over 1,200 characters.",
      );
    } finally {
      running = false;
    }
  }
  watch(vscode.window.activeTextEditor);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(watch),
    vscode.workspace.onDidChangeTextDocument(changed),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc === previous?.doc) previous = undefined;
      if (doc === suggestion?.doc) suggestion = undefined;
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      previous = undefined;
      suggestion = undefined;
    }),
    vscode.commands.registerCommand("kernivio.nextEdit", () => propose(false)),
    vscode.commands.registerCommand("kernivio.resolveConflict", () =>
      propose(true),
    ),
  );
  return () => running;
}
