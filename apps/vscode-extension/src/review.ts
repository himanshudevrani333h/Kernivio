import * as vscode from "vscode";
import { lineReviewRequest, lineReviewComment } from "@kernivio/chat-engine";
import { routing } from "./routing";
import { checkFile, safe, trusted } from "./context";

export function registerReview(
  context: vscode.ExtensionContext,
  busy: () => boolean,
): () => boolean {
  const controller = vscode.comments.createCommentController(
    "kernivio.review",
    "Kernivio review",
  );
  const notes: {
    doc: vscode.TextDocument;
    version: number;
    line: number;
    thread: vscode.CommentThread;
  }[] = [];
  let pending: { doc: vscode.TextDocument; abort: AbortController } | undefined;
  function clear(doc?: vscode.TextDocument) {
    if (!doc || pending?.doc === doc) pending?.abort.abort();
    for (let i = notes.length - 1; i >= 0; i--) {
      if (!doc || notes[i]!.doc === doc)
        notes.splice(i, 1)[0]!.thread.dispose();
    }
  }
  function unavailable(reason: string) {
    void vscode.window.showInformationMessage(reason);
    return false;
  }
  async function review() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !trusted())
      return unavailable(
        "Open a trusted local code document to review a line.",
      );
    if (pending || busy())
      return unavailable("Finish the current Kernivio operation first.");
    const doc = editor.document,
      version = doc.version;
    const line = editor.selection.active.line;
    const abort = new AbortController();
    pending = { doc, abort };
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]);
    const valid = () =>
      !signal.aborted && trusted() && !doc.isClosed && doc.version === version;
    let reason =
      "Choose a non-sensitive local code line up to 1,000 UTF-8 bytes.";
    try {
      await checkFile(doc);
      if (!valid()) return false;
      const source = doc.lineAt(line);
      const { prompt, format } = lineReviewRequest(safe(source.text));
      reason =
        "Review unavailable. Start Ollama and run Kernivio: Set Up Local AI with a local chat model.";
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Reviewing line " + (line + 1),
          cancellable: true,
        },
        async (_, token) => {
          const cancel = token.onCancellationRequested(() => abort.abort());
          try {
            const client = routing(context);
            await checkFile(doc);
            if (!valid()) return false;
            let raw = "";
            const result = await client.chat(
              "review",
              [{ role: "user", content: prompt }],
              signal,
              (s) => {
                raw += s;
              },
              format,
            );
            reason =
              "No usable review returned. Try another line or local model.";
            if (result.truncated) return unavailable(reason);
            const body = safe(lineReviewComment(raw));
            await checkFile(doc);
            if (!valid()) return false;
            const comments = [
              {
                body,
                mode: vscode.CommentMode.Preview,
                author: { name: "Kernivio (AI review)" },
              },
            ];
            const existing = notes.find(
              (n) => n.doc === doc && n.line === line,
            );
            const thread =
              existing?.thread ??
              controller.createCommentThread(doc.uri, source.range, comments);
            thread.canReply = false;
            if (existing) thread.comments = comments;
            else notes.push({ doc, version, line, thread });
            thread.collapsibleState =
              vscode.CommentThreadCollapsibleState.Expanded;
            if (notes.length > 50) notes.shift()!.thread.dispose();
            return true;
          } finally {
            cancel.dispose();
          }
        },
      );
    } catch {
      if (abort.signal.aborted) return false;
      return unavailable(signal.aborted ? "Line review timed out." : reason);
    } finally {
      pending = undefined;
    }
  }
  async function next() {
    if (!trusted() || !notes.length)
      return unavailable(
        "No current review comments. Run Kernivio: Review Current Line.",
      );
    const editor = vscode.window.activeTextEditor;
    const index = notes.findIndex(
      (n) =>
        n.doc === editor?.document && n.line === editor.selection.active.line,
    );
    const note = notes[(index + 1) % notes.length]!;
    const { doc, line, version } = note;
    try {
      await checkFile(doc);
      if (!notes.includes(note) || doc.version !== version || !trusted())
        return false;
      const target = await vscode.window.showTextDocument(doc);
      if (!notes.includes(note) || doc.version !== version || !trusted())
        return false;
      const range = doc.lineAt(line).range;
      target.selection = new vscode.Selection(range.start, range.start);
      target.revealRange(range);
      note.thread.collapsibleState =
        vscode.CommentThreadCollapsibleState.Expanded;
      return true;
    } catch {
      clear(doc);
      return unavailable("Review document is no longer available.");
    }
  }
  context.subscriptions.push(
    controller,
    vscode.commands.registerCommand("kernivio.reviewLine", review),
    vscode.commands.registerCommand("kernivio.nextReview", next),
    vscode.commands.registerCommand("kernivio.clearReviews", () => clear()),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length) clear(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => clear(doc)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => clear()),
    { dispose: () => clear() },
  );
  return () => !!pending;
}
