import * as vscode from "vscode";

// Generated text must not go through a disk-backed OutputChannel.
export class LocalResponse implements vscode.TextDocumentContentProvider {
  private readonly uri = vscode.Uri.parse("kernivio-response:/Local%20AI.txt");
  private readonly changes = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changes.event;
  private text = "";
  provideTextDocumentContent() {
    return this.text;
  }
  async open() {
    this.text = "";
    this.changes.fire(this.uri);
    const doc = await vscode.workspace.openTextDocument(this.uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }
  append(text: string) {
    this.text += text;
    this.changes.fire(this.uri);
  }
  dispose() {
    this.text = "";
    this.changes.dispose();
  }
}
