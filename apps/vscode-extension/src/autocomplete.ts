import * as vscode from "vscode";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  Autocomplete,
  eligible,
  percentiles,
} from "@kernivio/autocomplete-engine";
import {
  Ollama,
  InferenceError,
  registry,
  available,
  type Infill,
} from "@kernivio/inference-core";

export function registerAutocomplete(
  context: vscode.ExtensionContext,
  busy: () => boolean,
) {
  const engine = new Autocomplete();
  const provider = new Ollama();
  const samples: number[] = [];
  let status = "Waiting for a code edit";
  let offered = 0,
    accepted = 0;
  const stats = () => ({ status, offered, accepted, ...percentiles(samples) });
  const registration = vscode.languages.registerInlineCompletionItemProvider(
    [{ scheme: "file" }, { scheme: "untitled" }],
    {
      async provideInlineCompletionItems(doc, pos, ctx, token) {
        const editor = vscode.window.activeTextEditor;
        const config = vscode.workspace.getConfiguration(
          "kernivio.autocomplete",
          doc,
        );
        if (
          !vscode.workspace.isTrusted ||
          vscode.env.remoteName ||
          busy() ||
          !config.get<boolean>("enabled") ||
          config.get<string[]>("disabledLanguages")?.includes(doc.languageId) ||
          ctx.selectedCompletionInfo ||
          !editor ||
          editor.document !== doc ||
          editor.selections.length !== 1 ||
          !editor.selection.isEmpty ||
          !eligible(doc.fileName) ||
          doc.uri.authority ||
          token.isCancellationRequested
        )
          return;
        const version = doc.version;
        const current = () =>
          !token.isCancellationRequested &&
          !busy() &&
          !doc.isClosed &&
          doc.version === version &&
          vscode.workspace.isTrusted &&
          vscode.window.activeTextEditor === editor &&
          editor.selection.active.isEqual(pos) &&
          editor.selection.isEmpty;
        if (!current()) return;
        const start = performance.now();
        const offset = doc.offsetAt(pos);
        const before = doc.getText(
          new vscode.Range(doc.positionAt(Math.max(0, offset - 4096)), pos),
        );
        const after = doc.getText(
          new vscode.Range(pos, doc.positionAt(offset + 1536)),
        );
        const header =
          offset > 1024
            ? doc.getText(
                new vscode.Range(
                  new vscode.Position(0, 0),
                  doc.positionAt(Math.min(2048, offset)),
                ),
              )
            : "";
        const manual =
          ctx.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
        const multiline =
          Boolean(config.get<boolean>("multiline")) &&
          (manual || !doc.lineAt(pos).text.trim());
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() =>
          controller.abort(),
        );
        try {
          const text = await engine.suggest(
            {
              document: doc.uri.toString(),
              version,
              offset,
              current,
              context: {
                language: doc.languageId,
                before,
                after,
                header,
                multiline,
              },
              delayMs: manual
                ? 0
                : Math.min(
                    1500,
                    Math.max(50, config.get<number>("delay") ?? 250),
                  ),
              resolve: async (signal) => {
                if (doc.uri.scheme === "file") {
                  const actual = await realpath(doc.fileName);
                  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
                  if (!eligible(actual))
                    throw new InferenceError("Excluded document");
                  if (folder) {
                    const path = relative(
                      await realpath(folder.uri.fsPath),
                      actual,
                    );
                    if (
                      isAbsolute(path) ||
                      path === ".." ||
                      path.startsWith(".." + sep)
                    )
                      throw new InferenceError(
                        "Document outside workspace root",
                      );
                  }
                }
                if (!current()) throw new InferenceError("Document changed");
                const state = await provider.inspect(signal);
                const pin = context.globalState.get<string>("kernivio.pin");
                const models = registry.filter(
                  (m) => m.capabilities.fim && available(m, state.installed),
                );
                const model = models.find((m) => m.digest === pin) ?? models[0];
                if (!model)
                  throw new InferenceError(
                    "Run Kernivio: Set Up Local AI to install a compatible model.",
                  );
                return {
                  digest: model.digest,
                  fill: (input: Infill, s: AbortSignal) =>
                    provider.infill(model, input, s),
                };
              },
            },
            controller.signal,
          );
          if (!current()) return;
          if (!text) {
            status = "No suggestion returned";
            return;
          }
          offered++;
          samples.push(Math.round(performance.now() - start));
          if (samples.length > 100) samples.shift();
          status = "Ready";
          return [
            new vscode.InlineCompletionItem(text, new vscode.Range(pos, pos), {
              command: "kernivio.completionAccepted",
              title: "Record local acceptance",
            }),
          ];
        } catch (error) {
          if (current())
            status =
              error instanceof InferenceError
                ? error.message
                : "Local inference unavailable. Check Ollama and model setup.";
          return;
        } finally {
          subscription.dispose();
        }
      },
    },
  );
  context.subscriptions.push(
    registration,
    vscode.commands.registerCommand("kernivio.completionAccepted", () => {
      accepted++;
    }),
    vscode.commands.registerCommand("kernivio.completionStatus", () => {
      const { p50, p95, count } = stats();
      const enabled = vscode.workspace
        .getConfiguration("kernivio.autocomplete")
        .get<boolean>("enabled");
      const message = !enabled
        ? "Disabled"
        : !vscode.workspace.isTrusted || vscode.env.remoteName
          ? "Requires a trusted local window"
          : status;
      void vscode.window.showInformationMessage(
        "Kernivio: " +
          message +
          " | " +
          offered +
          " returned, " +
          accepted +
          " accepted" +
          (count
            ? " | last " + count + " p50 " + p50 + " ms, p95 " + p95 + " ms"
            : ""),
      );
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document === vscode.window.activeTextEditor?.document)
        engine.cancel();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => engine.clear()),
    vscode.workspace.onDidCloseTextDocument(() => engine.clear()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("kernivio.autocomplete")) engine.clear();
    }),
    { dispose: () => engine.clear() },
  );
  return stats;
}
