import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runMcp, type McpOperation } from "@kernivio/agent-core";
import { sensitive } from "@kernivio/autocomplete-engine";
import { trusted } from "./context";

const sha256 =
  "057c0ce9c0522f3b4792de2e52b36c625d1e8bdcbae99f88d68c023d385d0824";
export function registerMcp(
  context: vscode.ExtensionContext,
  busy: () => boolean,
) {
  let active: AbortController | undefined;
  let stage = "";
  const pages = new Map<string, string>();
  const refresh = new vscode.EventEmitter<vscode.Uri>();
  function reset() {
    active?.abort();
    for (const key of [...pages.keys()]) {
      pages.delete(key);
      refresh.fire(vscode.Uri.parse(key));
    }
  }
  async function start() {
    const folders = vscode.workspace.workspaceFolders;
    if (
      active ||
      busy() ||
      !trusted() ||
      !folders?.length ||
      folders.some((f) => f.uri.scheme !== "file" || f.uri.authority)
    ) {
      void vscode.window.showInformationMessage(
        "Open a trusted local folder and finish other Kernivio operations first.",
      );
      return false;
    }
    const controller = new AbortController();
    active = controller;
    const token = new vscode.CancellationTokenSource();
    const session = Symbol();
    let declined = false;
    const current = () =>
      trusted() && active === controller && !controller.signal.aborted;
    const script = context.asAbsolutePath("mcp-local.mjs");
    const node =
      process.platform === "win32"
        ? join(
            process.env.ProgramFiles ?? "C:\\Program Files",
            "nodejs",
            "node.exe",
          )
        : "/usr/bin/node";
    const cancel = () => token.cancel();
    controller.signal.addEventListener("abort", cancel, { once: true });
    async function page(title: string, value: string) {
      if (!current()) return;
      const uri = vscode.Uri.parse(
        "kernivio-mcp:/" + randomUUID() + "/" + title + ".txt",
      );
      pages.set(uri.toString(), value);
      const doc = await vscode.workspace.openTextDocument(uri);
      if (current())
        await vscode.window.showTextDocument(doc, { preview: true });
    }
    async function confirm(
      title: string,
      data: unknown,
      yes: string,
      signal: AbortSignal,
    ) {
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await page(
          title,
          (title === "Launch"
            ? "Run the packaged local example with restricted Node permissions. Only approve trusted code. Discovery sends no workspace contents."
            : "Send only this request to the approved local example. Check arguments for private data.") +
            "\n\n" +
            JSON.stringify(data, null, 2),
        );
        if (!current() || signal.aborted) return false;
        stage = title;
        const decision = await vscode.window.showQuickPick(
          ["Reject", yes],
          {
            title:
              "Kernivio MCP · review the complete request before approving",
            ignoreFocusOut: true,
          },
          token.token,
        );
        declined = decision !== yes;
        return !declined && current() && !signal.aborted;
      } finally {
        stage = "";
        signal.removeEventListener("abort", cancel);
      }
    }
    try {
      const output = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Kernivio · local MCP example",
          cancellable: true,
        },
        async (_, progress) => {
          const listener = progress.onCancellationRequested(() =>
            controller.abort(),
          );
          try {
            return await runMcp(
              { transport: "stdio", script, sha256 },
              {
                node,
                scope: () => ({
                  session,
                  mode: "agent",
                  trusted: current(),
                  local: !vscode.env.remoteName,
                  roots: folders.map((f) => f.index),
                }),
                approve: (launch, signal) =>
                  confirm("Launch", launch, "Launch once", signal),
                select: async (
                  catalog,
                  signal,
                ): Promise<McpOperation | undefined> => {
                  signal.addEventListener("abort", cancel, { once: true });
                  try {
                    await page(
                      "Catalog",
                      "Untrusted discovery metadata · " +
                        JSON.stringify(catalog, null, 2),
                    );
                    if (!current() || signal.aborted) return;
                    const items = [
                      ...catalog.tools.map((t) => ({
                        label: "Tool · " + t.name,
                        category: "tool",
                        id: t.name,
                      })),
                      ...catalog.resources.map((r) => ({
                        label: "Resource · " + r.name,
                        category: "resource",
                        id: r.uri,
                      })),
                      ...catalog.prompts.map((p) => ({
                        label: "Prompt · " + p.name,
                        category: "prompt",
                        id: p.name,
                      })),
                    ];
                    stage = "Catalog";
                    const item = await vscode.window.showQuickPick(
                      items,
                      {
                        title:
                          "Choose one local operation · Esc closes the server",
                      },
                      token.token,
                    );
                    if (!item || !current() || signal.aborted) return;
                    if (item.category === "resource")
                      return {
                        method: "resources/read",
                        params: { uri: item.id },
                      };
                    const tool = item.category === "tool";
                    stage = "Input";
                    const input = await vscode.window.showInputBox(
                      {
                        title: tool
                          ? "Text to count"
                          : "Topic for the explanation prompt",
                        value: tool ? "Local example text" : "local inference",
                        prompt:
                          "Use sample data only. Review the exact request next.",
                        validateInput: (value) =>
                          !value.trim() ||
                          value.length > 200 ||
                          sensitive.test(value) ||
                          /[\p{Cc}\p{Cf}]/u.test(value)
                            ? "Enter up to 200 characters without credentials."
                            : undefined,
                      },
                      token.token,
                    );
                    if (!input || !current() || signal.aborted) return;
                    return tool
                      ? {
                          method: "tools/call",
                          params: { name: item.id, arguments: { text: input } },
                        }
                      : {
                          method: "prompts/get",
                          params: {
                            name: item.id,
                            arguments: { topic: input },
                          },
                        };
                  } finally {
                    stage = "";
                    signal.removeEventListener("abort", cancel);
                  }
                },
                approveOperation: (call, signal) =>
                  confirm("Request", call, "Send once", signal),
              },
              controller.signal,
            );
          } finally {
            listener.dispose();
          }
        },
      );
      if (!output || !current()) return false;
      await page(
        "Result",
        "Untrusted local MCP output · " +
          output.method +
          "\n\n" +
          output.untrustedText,
      );
      return current();
    } catch {
      if (current() && !declined)
        void vscode.window.showInformationMessage(
          "MCP session unavailable or timed out. Check the bundled server and standalone Node 26 at " +
            node +
            ".",
        );
      return false;
    } finally {
      stage = "";
      controller.abort();
      token.dispose();
      active = undefined;
    }
  }
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider("kernivio-mcp", {
      onDidChange: refresh.event,
      provideTextDocumentContent: (uri) =>
        trusted() ? (pages.get(uri.toString()) ?? "") : "",
    }),
    vscode.workspace.onDidCloseTextDocument((doc) =>
      pages.delete(doc.uri.toString()),
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(reset),
    vscode.commands.registerCommand("kernivio.mcp", start),
    { dispose: reset },
    refresh,
  );
  return {
    busy: () => !!active,
    test: { stage: () => stage, cancel: () => active?.abort() },
  };
}
