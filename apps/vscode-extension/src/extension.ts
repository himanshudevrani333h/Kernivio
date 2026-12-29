import { routing } from "./routing";
import { registerSetup } from "./setup";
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
  const setup = registerSetup(context, () => busy());
  const router = routing(context);
  router.authorize = setup.guard;
  router.agentAssignment = () =>
    setup.allowed("agent") ? setup.activeAgent()?.digest : undefined;
  router.offline = () => {
    if (setup.allowed("chat")) setup.reconnect();
  };
  const output = vscode.window.createOutputChannel("Kernivio");
  const root = vscode.Uri.joinPath(context.extensionUri, "dist", "ui");
  const port = {
    isTrusted: () => vscode.workspace.isTrusted,
    loggingPreference: () =>
      vscode.workspace.getConfiguration("kernivio").get<unknown>("logging"),
  };
  const modelsBusy = registerModels(
    context,
    () =>
      setup.busy() ||
      reviewing() ||
      chat.busy() ||
      search.busy() ||
      agent.busy(),
    () => {
      void chat.refresh();
    },
  );
  const chat = registerChat(
    context,
    () => reviewing() || modelsBusy() || search.busy() || agent.busy(),
    {
      allowed: setup.allowed,
      modes: setup.getModes,
      configure: setup.configureAgent,
      diagnose: setup.diagnoseAgent,
      agentProof: setup.activeAgent,
      reconnect: setup.reconnect,
      runPanel: (...args) => agent.runPanel(...args),
      excerpt: (signal) => search.excerpt(signal),
    },
  );
  const search = registerSearch(
    context,
    () => reviewing() || modelsBusy() || chat.busy() || agent.busy(),
    () => setup.allowed("embeddings"),
  );
  const agent = registerAgent(
    context,
    (fromPanel) =>
      reviewing() ||
      modelsBusy() ||
      (!fromPanel && chat.busy()) ||
      search.busy(),
    search.lookup,
    () => setup.allowed("agent"),
    () => setup.activeAgent()?.evidence?.strategy,
  );
  const native = registerNative(context, () => busy() || reviewing());
  const mcp = registerMcp(context, () => busy() || reviewing());
  const busy = (): boolean =>
    setup.busy() ||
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
    () => setup.allowed("vision"),
  );
  const completionStats = registerAutocomplete(
    context,
    () => !setup.allowed("autocomplete") || reviewing() || busy(),
  );
  let renders = 0;
  const diagnosticsUri = vscode.Uri.parse("kernivio-hardware:/Hardware.txt");
  let lines: string[] = [];
  const diagnosticsChanged = new vscode.EventEmitter<vscode.Uri>();
  let pending: AbortController | undefined;
  async function inspect() {
    if (!vscode.workspace.isTrusted || pending) return;

    const controller = new AbortController();
    pending = controller;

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
      if (vscode.workspace.isTrusted) {
        diagnosticsChanged.fire(diagnosticsUri);
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(diagnosticsUri),
          { preview: true, preserveFocus: true },
        );
        void chat.refresh();
      }
    }
  }
  context.subscriptions.push(
    diagnosticsChanged,
    vscode.workspace.registerTextDocumentContentProvider("kernivio-hardware", {
      onDidChange: diagnosticsChanged.event,
      provideTextDocumentContent: (uri) =>
        vscode.workspace.isTrusted &&
        uri.toString() === diagnosticsUri.toString()
          ? lines.join("\n")
          : undefined,
    }),
    vscode.commands.registerCommand("kernivio.hardware", inspect),
    { dispose: () => pending?.abort() },
  );

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(view) {
      const web = view.webview;
      const binding = chat.bind(web);
      const setupBinding = setup.bind(web);
      web.options = { enableScripts: true, localResourceRoots: [root] };
      function render() {
        logStatus(output, snapshot(port));
        const nonce = randomBytes(24).toString("hex");
        const css = web.asWebviewUri(vscode.Uri.joinPath(root, "chat.css"));
        const src = web.asWebviewUri(vscode.Uri.joinPath(root, "status.js"));
        web.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${css}"><title>Kernivio</title></head><body><main id="root"></main><script type="module" nonce="${nonce}" src="${src}"></script></body></html>`;
        renders++;
      }
      const visibility = view.onDidChangeVisibility(() => {
        if (view.visible) void chat.refresh();
      });
      const changes = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("kernivio.logging"))
          logStatus(output, snapshot(port));
      });
      const trust = vscode.workspace.onDidGrantWorkspaceTrust(
        () => void setup.initialize(),
      );
      view.onDidDispose(() => {
        visibility.dispose();
        binding.dispose();
        setupBinding.dispose();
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
          setup: setup.test,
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
