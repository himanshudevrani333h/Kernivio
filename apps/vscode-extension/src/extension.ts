import { registerChat } from "./chat";
import { registerReview } from "./review";
import { registerEdits } from "./edits";
import { registerWorkflows } from "./workflows";
import { registerAgent } from "./agent";
import { registerMcp } from "./mcp";
import { editorSymbols } from "./symbols";
import { registerSearch } from "./search";
import { registerAutocomplete } from "./autocomplete";
import { registerModels } from "./models";
import { registerNative } from "./native";
import { profile, diagnostics } from "@kernivio/hardware-profiler";
import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { snapshot, logStatus } from "@kernivio/foundation";
export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("Kernivio");
  const root = vscode.Uri.joinPath(context.extensionUri, "dist", "ui");
  const port = {
    isTrusted: () => vscode.workspace.isTrusted,
    loggingPreference: () =>
      vscode.workspace.getConfiguration("kernivio").get<unknown>("logging"),
  };
  const modelsBusy = registerModels(
    context,
    () => reviewing() || chat.busy() || search.busy() || agent.busy(),
  );
  const chat = registerChat(
    context,
    () => reviewing() || modelsBusy() || search.busy() || agent.busy(),
  );
  const search = registerSearch(
    context,
    () => reviewing() || modelsBusy() || chat.busy() || agent.busy(),
  );
  const agent = registerAgent(
    context,
    () => reviewing() || modelsBusy() || chat.busy() || search.busy(),
    search.lookup,
  );
  const native = registerNative(context, () => busy() || reviewing());
  const mcp = registerMcp(context, () => busy() || reviewing());
  const busy = (): boolean =>
    native.busy() ||
    mcp.busy() ||
    modelsBusy() ||
    chat.busy() ||
    search.busy() ||
    agent.busy();
  const reviewing = (): boolean =>
    native.busy() || mcp.busy() || lineReview() || editing() || drafting();
  const lineReview = registerReview(
    context,
    () => busy() || editing() || drafting(),
  );
  const editing = registerEdits(
    context,
    chat.proposals,
    () => busy() || lineReview() || drafting(),
  );
  const drafting = registerWorkflows(
    context,
    () => busy() || lineReview() || editing(),
  );
  const completionStats = registerAutocomplete(
    context,
    () => reviewing() || busy(),
  );
  let renders = 0;
  let refresh: (() => void) | undefined;
  let lines: string[] = [];
  let pending: AbortController | undefined;
  async function inspect() {
    if (!vscode.workspace.isTrusted || pending) return;
    await vscode.commands.executeCommand("kernivio.status.focus");
    if (!vscode.workspace.isTrusted || pending) return;
    const controller = new AbortController();
    pending = controller;
    lines = ["Reading host hardware..."];
    refresh?.();
    try {
      const remote =
        Boolean(vscode.env.remoteName) &&
        context.extension.extensionKind === vscode.ExtensionKind.Workspace;
      const result = await profile(
        remote ? "remote" : "local",
        controller.signal,
      );
      lines = diagnostics(result);
      return result;
    } catch {
      lines = [
        "Hardware inspection unavailable. Try again from the view toolbar.",
      ];
      return undefined;
    } finally {
      pending = undefined;
      refresh?.();
    }
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("kernivio.hardware", inspect),
    { dispose: () => pending?.abort() },
  );

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(view) {
      const web = view.webview;
      const binding = chat.bind(web);
      web.options = { enableScripts: true, localResourceRoots: [root] };
      function render() {
        const state = snapshot(port);
        logStatus(output, state);
        const nonce = randomBytes(24).toString("hex");
        const css = web.asWebviewUri(vscode.Uri.joinPath(root, "chat.css"));
        const src = web.asWebviewUri(vscode.Uri.joinPath(root, "status.js"));
        web.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${css}"><title>Kernivio</title></head><body><main id="root" data-hardware='${encodeURIComponent(JSON.stringify(lines)).replaceAll("'", "%27")}' data-status='${JSON.stringify(state)}'></main><script type="module" nonce="${nonce}" src="${src}"></script></body></html>`;
        renders++;
      }
      refresh = render;
      const changes = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("kernivio.logging")) render();
      });
      const trust = vscode.workspace.onDidGrantWorkspaceTrust(render);
      view.onDidDispose(() => {
        if (refresh === render) {
          refresh = undefined;
          pending?.abort();
        }
        binding.dispose();
        changes.dispose();
        trust.dispose();
      });
      render();
    },
  };
  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider("kernivio.status", provider),
  );
  return {
    chatTest: chat.test,
    completionStats,
    renderCount: () => renders,
    ...(context.extensionMode === vscode.ExtensionMode.Test
      ? {
          editorSymbols,
          lookup: search.lookup,
          openResult: search.openResult,
          agent: agent.test,
          mcp: mcp.test,
          native,
          missingReviewModel: (missing: boolean) =>
            context.globalState.update(
              "kernivio.pin",
              missing ? "missing-test-model" : undefined,
            ),
        }
      : {}),
  };
}
