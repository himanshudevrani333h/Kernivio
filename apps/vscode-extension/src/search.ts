import * as vscode from "vscode";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { workspaceFiles } from "@kernivio/codebase-indexer";
import { sensitive } from "@kernivio/autocomplete-engine";
import { editorSymbols } from "./symbols";
import { ChatError } from "@kernivio/chat-engine";
import { trusted, checkFile, safe, bounded } from "./context";
import { routing } from "./routing";

type Mode = "keywords" | "symbols" | "hybrid";
export interface SearchRequest {
  paths: string[];
  mode: Mode;
  query: string;
}
export interface Result {
  root: number;
  path: string;
  label: string;
  line: number;
  offset: number;
  digest: string;
}

export function registerSearch(
  context: vscode.ExtensionContext,
  busy: () => boolean,
  embeddingsReady: () => boolean,
) {
  let active: AbortController | undefined;
  let idle: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  function expire() {
    clearTimeout(timer);
    if (idle) void idle.terminate();
    idle = undefined;
  }
  function cancel() {
    active?.abort();
    expire();
  }
  async function lookup(
    mode: Mode,
    query: string,
    signal: AbortSignal,
    selectedRoot?: number,
  ) {
    if (mode === "hybrid" && !embeddingsReady())
      throw Error("Verify the local embedding model in Kernivio setup.");
    const execute = () => runLookup(mode, query, signal, selectedRoot);
    return mode === "hybrid"
      ? routing(context).queue.run("embedding", signal, execute)
      : execute();
  }
  async function runLookup(
    mode: Mode,
    query: string,
    signal: AbortSignal,
    selectedRoot?: number,
  ) {
    if (
      !trusted() ||
      !query.trim() ||
      Buffer.byteLength(query) > 240 ||
      sensitive.test(query)
    )
      throw Error("query");
    const { paths, provider } = await editorSymbols();
    signal.throwIfAborted();
    if (selectedRoot !== undefined && !paths[selectedRoot]) throw Error("root");
    const request: SearchRequest = {
      paths: selectedRoot === undefined ? paths : [paths[selectedRoot]!],
      mode,
      query,
    };
    clearTimeout(timer);
    if (mode === "hybrid" || selectedRoot !== undefined) expire();
    const reuse = idle;
    idle = undefined;
    const worker =
      reuse ??
      new Worker(context.asAbsolutePath("dist/search-worker.mjs"), {
        workerData: request,
        execArgv: [],
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
    if (!reuse) {
      const invalidate = () => {
        if (idle === worker) expire();
      };
      worker.on("error", invalidate);
      worker.on("exit", invalidate);
      worker.on("message", (msg) => {
        if (msg.kind === "error") invalidate();
      });
    }
    let cleanup = () => {};
    try {
      const results = await new Promise<Result[]>((resolve, reject) => {
        const abort = () => reject(Error("cancelled"));
        const failed = () => reject(Error("worker"));
        const message = (
          msg:
            | { kind: "done"; results: Result[] }
            | { kind: "editor"; file: Parameters<typeof provider>[0] }
            | { kind: "error"; reason: string },
        ) => {
          if (!trusted() || signal.aborted) {
            reject(Error("cancelled"));
            return;
          }
          if (msg.kind === "done") resolve(msg.results);
          else if (msg.kind === "editor" && mode === "symbols") {
            provider(
              { ...msg.file, root: selectedRoot ?? msg.file.root },
              signal,
            )
              .then((items) => worker.postMessage(items))
              .catch(reject);
          } else
            reject(
              Error(
                msg.kind === "error" && msg.reason === "model"
                  ? "model"
                  : "index",
              ),
            );
        };
        signal.addEventListener("abort", abort, { once: true });
        worker.once("error", failed);
        worker.once("exit", failed);
        worker.on("message", message);
        const timeout = setTimeout(failed, 180000);
        cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          worker.off("error", failed);
          worker.off("exit", failed);
          worker.off("message", message);
        };
        if (reuse) worker.postMessage(request);
      });
      signal.throwIfAborted();
      if (mode !== "hybrid" && selectedRoot === undefined) {
        idle = worker;
        timer = setTimeout(expire, 60000);
      }
      return results;
    } finally {
      cleanup();
      if (idle !== worker) await worker.terminate();
    }
  }
  async function resolveResult(result: Result, signal: AbortSignal) {
    const folders = vscode.workspace.workspaceFolders;
    if (!trusted() || !folders?.length) throw Error("stale");
    const { root, path, digest, offset, line } = result;
    const read = await workspaceFiles(folders.map((f) => f.uri.fsPath));
    const text = await read(root, path);
    if (
      text === undefined ||
      createHash("sha256").update(text).digest("hex") !== digest
    )
      throw Error("stale");
    signal.throwIfAborted();
    const doc = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(folders[root]!.uri, path),
    );
    await checkFile(doc);
    if (signal.aborted || doc.isDirty || doc.getText() !== text)
      throw Error("stale");
    const at = offset
      ? doc.positionAt(offset)
      : new vscode.Position(line - 1, 0);
    return { doc, at };
  }
  async function openResult(result: Result, signal: AbortSignal) {
    const { doc, at } = await resolveResult(result, signal);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(at, at),
    });
  }
  async function command() {
    if (!trusted() || !vscode.workspace.workspaceFolders?.length) {
      void vscode.window.showWarningMessage(
        "Open a trusted local workspace to search.",
      );
      return;
    }
    if (active || busy()) {
      void vscode.window.showInformationMessage(
        "Wait for the current Kernivio operation to finish.",
      );
      return;
    }
    const controller = new AbortController();
    active = controller;
    try {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "Keywords", mode: "keywords" as const },
          {
            label: "Symbols",
            mode: "symbols" as const,
            description:
              "Uses installed language providers and the local TypeScript parser",
          },
          ...(embeddingsReady()
            ? [
                {
                  label: "Hybrid",
                  mode: "hybrid" as const,
                  description: "Keywords and local Ollama embeddings",
                },
              ]
            : []),
        ],
        { title: "Search saved workspace files" },
      );
      if (!choice || controller.signal.aborted) return;
      const query = await vscode.window.showInputBox({
        title: "Search workspace",
        prompt: "Enter keywords, a symbol or a short question",
        validateInput: (value) =>
          !value.trim() ||
          Buffer.byteLength(value) > 240 ||
          sensitive.test(value)
            ? "Use 1–240 UTF-8 bytes without credentials."
            : undefined,
      });
      if (!query || controller.signal.aborted) return;
      if (
        choice.mode === "hybrid" &&
        (await vscode.window.showInformationMessage(
          "Send the query and up to four 240-byte excerpts per eligible file to local Ollama (all-minilm:22m)? Secret detection is heuristic.",
          { modal: true },
          "Search locally",
        )) !== "Search locally"
      )
        return;
      const results = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Kernivio: Searching workspace",
          cancellable: true,
        },
        async (_, token) => {
          const subscription = token.onCancellationRequested(() =>
            controller.abort(),
          );
          try {
            return await lookup(choice.mode, query, controller.signal);
          } finally {
            subscription.dispose();
          }
        },
      );
      if (controller.signal.aborted) return;
      if (!results.length) {
        void vscode.window.showInformationMessage(
          "No matching saved files found.",
        );
        return;
      }
      const folders = vscode.workspace.workspaceFolders;
      const pick = await vscode.window.showQuickPick(
        results.map((result) => ({
          label: result.label,
          description: folders[result.root]?.name + " / " + result.path,
          result,
        })),
        { title: "Open a search result" },
      );
      if (!pick || controller.signal.aborted || !trusted()) return;
      await openResult(pick.result, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        void vscode.window.showWarningMessage(
          error instanceof Error && error.message === "stale"
            ? "File changed. Search again."
            : "Search unavailable. Check local workspace limits and, for hybrid search, the verified Ollama all-minilm:22m installation.",
        );
    } finally {
      controller.abort();
      active = undefined;
    }
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("kernivio.search", command),
    vscode.workspace.onDidChangeWorkspaceFolders(cancel),
    { dispose: cancel },
  );
  return {
    busy: () => !!active,
    lookup,
    openResult,
    async excerpt(signal: AbortSignal) {
      const query = await vscode.window.showInputBox({
        title: "Attach workspace context",
        prompt: "Search saved files by keyword, then choose one excerpt",
        validateInput: (text) =>
          !text.trim() || Buffer.byteLength(text) > 240 || sensitive.test(text)
            ? "Enter up to 240 bytes without credentials."
            : undefined,
      });
      if (!query || !trusted() || signal.aborted) return;
      const results = await lookup("keywords", query, signal);
      if (!results.length)
        throw new ChatError("No matching saved files found.");
      const pick = await vscode.window.showQuickPick(
        results.map((result) => ({
          label: result.label,
          description:
            vscode.workspace.workspaceFolders?.[result.root]?.name +
            " / " +
            result.path,
          result,
        })),
        { title: "Attach an excerpt around the match (up to 900 characters)" },
      );
      if (!pick || signal.aborted || !trusted()) return;
      const { doc, at } = await resolveResult(pick.result, signal);
      const start = doc.positionAt(Math.max(0, doc.offsetAt(at) - 350));
      const end = doc.positionAt(doc.offsetAt(start) + 900);
      return {
        label: safe(
          "Workspace / " +
            pick.result.path.slice(-120) +
            " · L" +
            (start.line + 1) +
            "–" +
            (end.line + 1),
        ),
        body: bounded(doc, new vscode.Range(start, end)),
      };
    },
  };
}
