import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
  action,
  ChatError,
  Conversations,
  fresh,
  messages,
  type Attachment,
  type Store,
  type View,
} from "@kernivio/chat-engine";
import {
  Ollama,
  available,
  registry,
  InferenceError,
  type ChatMessage,
} from "@kernivio/inference-core";
import { capture, target, checkFile, bounded, safe, trusted } from "./context";
import { Proposals } from "./proposals";

const instructions = {
  explain: "Explain this code and its assumptions.",
  tests:
    "Generate unit tests for this code, including edge cases. Do not claim to run them.",
  fix: "Fix the bug in this code without changing unrelated behavior.",
  refactor: "Refactor this code for clarity, preserving behavior.",
  document: "Add helpful documentation comments and keep the original code.",
};
type Operation = keyof typeof instructions | "inlineChat" | "edit";
export function registerChat(
  context: vscode.ExtensionContext,
  modelsBusy: () => boolean,
) {
  const provider = new Ollama();
  const proposals = new Proposals();
  const annotation = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      margin: "0 0 0 1.5em",
    },
  });
  let annotated: vscode.TextEditor | undefined;
  function clearAnnotation() {
    annotated?.setDecorations(annotation, []);
    annotated = undefined;
  }
  context.subscriptions.push(
    annotation,
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (annotated?.document === e.document) clearAnnotation();
    }),
    vscode.window.onDidChangeActiveTextEditor((e) => {
      if (annotated && e !== annotated) clearAnnotation();
    }),
  );

  let web: vscode.Webview | undefined;
  let active: AbortController | undefined;
  let chat: Conversations | undefined;
  let loading: Promise<Conversations> | undefined;
  let attached: Attachment[] = [];
  let notice = "",
    modelName = "",
    ready = false;
  let streaming = false;
  let updates = 0;
  let lastPublish = 0;
  const load = async () => {
    let key = context.workspaceState.get<string>("kernivio.chat.key");
    if (!key) {
      key = "kernivio.history." + randomUUID();
      await context.workspaceState.update("kernivio.chat.key", key);
    }
    const secret = key;
    const store: Store = {
      read: async () => context.secrets.get(secret),
      write: async (raw) => {
        try {
          await context.secrets.store(secret, raw);
        } catch {
          throw new ChatError(
            "History could not be saved. This session is in memory only.",
          );
        }
      },
    };
    try {
      return await Conversations.load(store, randomUUID());
    } catch {
      throw new ChatError(
        "Local history is unavailable. Existing data was not replaced.",
      );
    }
  };
  function publish() {
    if (!web || !ready) return;
    const c = trusted() ? chat : undefined;
    const state: View = {
      active: c?.data.active ?? "",
      sessions:
        c?.data.sessions.map((s) => ({
          id: s.id,
          title: s.turns[0]?.question.slice(0, 48) || "New conversation",
        })) ?? [],
      turns: c?.session.turns ?? [],
      labels: c ? attached.map((a) => a.label) : [],
      busy: streaming,
      notice: trusted() ? notice : "Open a trusted local window to chat.",
      model: modelName,
      canRetry: !!c?.retry(),
    };
    void web.postMessage(state);
  }
  async function generate(
    input: ChatMessage[],
    signal: AbortSignal,
    emit: (s: string) => void,
  ) {
    const inventory = await provider.inspect(signal);
    const selected = context.globalState.get<string>("kernivio.pin");
    const installed = registry.filter(
      (m) => m.capabilities.chat && available(m, inventory.installed),
    );
    const model =
      installed.find((m) => m.digest === selected) ??
      installed.find((m) => available(m, inventory.running)) ??
      installed[0];
    if (!model)
      throw new ChatError(
        "Run Kernivio: Set Up Local AI to install a verified model.",
      );
    modelName = model.name;
    return provider.chat(model, input, signal, emit);
  }
  async function run(
    work: (c: Conversations, signal: AbortSignal) => Promise<void>,
    inline = false,
  ) {
    if (!trusted() || active || modelsBusy()) {
      notice = !trusted()
        ? "Chat requires a trusted local workspace."
        : "Another local operation is running.";
      if (inline) void vscode.window.showWarningMessage(notice);
      publish();
      return;
    }
    const controller = new AbortController();
    active = controller;
    notice = "";
    try {
      loading ??= load();
      chat = await loading;
      await work(chat, controller.signal);
    } catch (error) {
      if (!chat) loading = undefined;
      notice = controller.signal.aborted
        ? "Stopped."
        : error instanceof ChatError || error instanceof InferenceError
          ? error.message
          : "Local chat unavailable. Check Ollama and try again.";
      if (inline) void vscode.window.showWarningMessage(notice);
    } finally {
      active = undefined;
      streaming = false;
      publish();
    }
  }
  async function send(
    c: Conversations,
    signal: AbortSignal,
    question: string,
    items: Attachment[],
    retry = false,
  ) {
    safe(question);
    streaming = true;
    await c.send(
      question,
      items,
      retry,
      signal,
      (input, emit) => generate(input, signal, emit),
      () => {
        updates++;
        if (attached === items) attached = [];
        if (!c.session.turns.at(-1)?.answer || Date.now() - lastPublish >= 50) {
          publish();
          lastPublish = Date.now();
        }
      },
    );
    if (signal.aborted) notice = "Stopped.";
  }
  async function receive(raw: unknown) {
    const parsed = action.safeParse(raw);
    if (!parsed.success) return;
    const a = parsed.data;
    if (a.type === "ready") {
      ready = true;
      if (chat || active || !trusted()) {
        publish();
        return;
      }
    }
    if (a.type === "stop") {
      if (streaming) active?.abort();
      return;
    }
    await run(async (c, signal) => {
      switch (a.type) {
        case "ready":
          break;
        case "attach": {
          if (attached.length >= 5)
            throw new ChatError("Remove an attachment first.");
          const item = await capture(a.kind);
          if (item) attached.push(item);
          break;
        }
        case "detach":
          attached.splice(a.index, 1);
          break;
        case "send":
          await send(c, signal, a.text, attached);
          break;
        case "retry": {
          const items = c.retry(),
            last = c.session.turns.at(-1);
          if (!attached.length && last && items)
            await send(c, signal, last.question, items, true);
          break;
        }
        case "new": {
          if (c.data.sessions.length >= 10)
            throw new ChatError("Delete a conversation first (10 maximum).");
          const h = fresh(randomUUID());
          c.data.sessions.unshift(...h.sessions);
          c.data.active = h.active;
          attached = [];
          await c.save();
          break;
        }
        case "select":
          if (c.data.sessions.some((s) => s.id === a.id)) {
            c.data.active = a.id;
            attached = [];
            await c.save();
          }
          break;
        case "delete": {
          if (
            !(await vscode.window.showWarningMessage(
              "Delete this local conversation?",
              { modal: true },
              "Delete",
            ))
          )
            break;
          c.forgetRetry();
          c.data.sessions = c.data.sessions.filter(
            (s) => s.id !== c.data.active,
          );
          if (!c.data.sessions.length)
            Object.assign(c.data, fresh(randomUUID()));
          else c.data.active = c.data.sessions[0]!.id;
          attached = [];
          await c.save();
          break;
        }
      }
    });
  }
  async function inline(op: Operation) {
    await run(async (c, signal) => {
      clearAnnotation();
      const editor = vscode.window.activeTextEditor;
      const snapshot = target();
      const { doc, version, range } = snapshot;
      await checkFile(doc);
      const body = bounded(doc, range);
      const question =
        op === "edit" || op === "inlineChat"
          ? await vscode.window.showInputBox({
              title: op === "edit" ? "Edit selection" : "Ask about selection",
              prompt: "Describe your request for local AI",
            })
          : instructions[op];
      if (!question) return;
      safe(question);
      if (doc.isClosed || doc.version !== version)
        throw new ChatError("Selection changed. Try again.");
      const items = [{ label: "Selection / " + doc.languageId, body }];
      if (op === "explain" || op === "tests" || op === "inlineChat") {
        await vscode.commands.executeCommand("kernivio.status.focus");
        await send(c, signal, question, items);
        const turn = c.session.turns.at(-1);
        if (
          op === "inlineChat" &&
          turn?.status === "complete" &&
          editor &&
          editor.document === doc &&
          doc.version === version &&
          vscode.window.visibleTextEditors.includes(editor)
        ) {
          annotated = editor;
          const text = turn.answer.replace(/\s+/g, " ").slice(0, 90);
          const hover = new vscode.MarkdownString().appendText(turn.answer);
          hover.isTrusted = false;
          editor.setDecorations(annotation, [
            {
              range,
              hoverMessage: hover,
              renderOptions: { after: { contentText: "Kernivio: " + text } },
            },
          ]);
        }
        return;
      }
      const input = messages(question, items, [], true);
      let answer = "";
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Preparing local edit",
          cancellable: true,
        },
        async (_, token) => {
          const cancel = token.onCancellationRequested(() => active?.abort());
          try {
            return await generate(input, signal, (part) => {
              answer += part;
            });
          } finally {
            cancel.dispose();
          }
        },
      );
      signal.throwIfAborted();
      await proposals.review(snapshot, answer, result.truncated);
    }, true);
  }
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      "kernivio-diff",
      proposals,
    ),
    vscode.commands.registerCommand("kernivio.chat", () =>
      vscode.commands.executeCommand("kernivio.status.focus"),
    ),
    ...(
      [...Object.keys(instructions), "edit", "inlineChat"] as Operation[]
    ).map((op) =>
      vscode.commands.registerCommand("kernivio." + op, () => inline(op)),
    ),
    { dispose: () => active?.abort() },
  );
  return {
    busy: () => !!active,
    bind(view: vscode.Webview) {
      web = view;
      ready = false;
      const listener = view.onDidReceiveMessage(receive);
      return new vscode.Disposable(() => {
        listener.dispose();
        if (web === view) {
          web = undefined;
          ready = false;
        }
      });
    },
    test:
      context.extensionMode === vscode.ExtensionMode.Test
        ? {
            receive,
            stats: () => ({
              labels: attached.length,
              id: chat?.data.active,
              ready,
              updates,
              streaming,
              notice,
              turns: chat?.session.turns.length,
              status: chat?.session.turns.at(-1)?.status,
              answerLength: chat?.session.turns.at(-1)?.answer.length,
            }),
            reload: async () => {
              loading = undefined;
              chat = undefined;
              await receive({ type: "ready" });
            },
          }
        : undefined,
  };
}
