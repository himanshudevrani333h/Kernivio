import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
  ChatError,
  Conversations,
  fresh,
  messages,
  type Attachment,
  type Store,
} from "@kernivio/chat-engine";
import { implementationRequest, type Modes } from "./modes";
import {
  registry,
  type RoleProof,
  type Inventory,
  InferenceError,
  type ChatMessage,
} from "@kernivio/inference-core";
import { capture, target, checkFile, bounded, safe, trusted } from "./context";
import { Proposals } from "./proposals";
import { routing } from "./routing";
import { modelPicker } from "./modelPicker";
import { request, sections, type Mode, type Panel } from "./panel";
import { workspaceTask } from "./workspaceTask";
import type { registerAgent } from "./agent";
import type { registerSearch } from "./search";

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
  workspace: Pick<ReturnType<typeof registerAgent>, "runPanel"> &
    Pick<ReturnType<typeof registerSearch>, "excerpt"> & {
      allowed: (role: "chat" | "agent") => boolean;
      reconnect: () => void;
      modes: (inventory?: Inventory, offline?: boolean) => Modes;
      configure: () => Promise<boolean>;
      diagnose: () => Promise<unknown>;
      agentProof: () => RoleProof | undefined;
    },
) {
  const provider = routing(context);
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
  let revision = randomUUID();
  const drafts = new Map<string, { text: string; mode: Mode }>();
  let activity: string[] = [];
  const picker = modelPicker(context, publish);
  const refresh = () => (web && ready ? picker.refresh() : undefined);
  const settings = () =>
    vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "@ext:" + context.extension.id,
    );
  const open = () => vscode.commands.executeCommand("kernivio.status.focus");
  function begin(c: Conversations, clearDraft = true) {
    revision = randomUUID();
    activity = [];
    modelName = "";
    if (clearDraft) {
      const draft = drafts.get(c.data.active);
      if (draft) drafts.set(c.data.active, { ...draft, text: "" });
    }
    streaming = true;
  }
  function progress(text: string) {
    activity = [...activity, text.slice(0, 240)].slice(-20);
    publish();
  }
  function stop() {
    if (streaming) active?.abort();
  }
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
  const currentModes = () =>
    workspace.modes(picker.inventory(), picker.read().status === "Offline");
  async function recover() {
    if (!vscode.workspace.isTrusted) {
      await vscode.commands.executeCommand("workbench.trust.manage");
      return false;
    }
    if (!vscode.workspace.workspaceFolders?.length) {
      await vscode.commands.executeCommand("vscode.openFolder");
      return false;
    }
    const ok = await workspace.configure();
    await refresh();
    publish();
    return ok;
  }
  function publish() {
    if (!web || !ready || !workspace.allowed("chat")) return;
    const c = trusted() ? chat : undefined;
    const draft = c ? drafts.get(c.data.active) : undefined;
    const state: Panel = {
      revision,
      mode: draft?.mode ?? "ask",
      draft: draft?.text ?? "",
      workspace: !!c && !!vscode.workspace.workspaceFolders?.length,
      runtime: picker.read(),
      modes: currentModes(),
      agentModel:
        registry.find((m) => m.digest === workspace.agentProof()?.digest)
          ?.name ?? "",
      activity: c ? activity : [],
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
      model: c ? modelName : "",
      canRetry: !!c?.retry(),
    };
    void web.postMessage(state);
  }
  async function generate(
    input: ChatMessage[],
    signal: AbortSignal,
    emit: (s: string) => void,
    task: "chat" | "edit" = "chat",
  ) {
    return provider.chat(task, input, signal, emit, undefined, (route) => {
      modelName = route.model.name;
      publish();
    });
  }
  async function run(
    work: (c: Conversations, signal: AbortSignal) => Promise<void>,
    inline = false,
  ) {
    if (!workspace.allowed("chat")) {
      if (inline) await open();
      return;
    }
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
      const previous = chat.data.active;
      try {
        await work(chat, controller.signal);
      } finally {
        if (previous !== chat.data.active) {
          revision = randomUUID();
          activity = [];
          modelName = "";
        }
      }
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
      if (streaming) void refresh();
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
    let started = false;
    await c.send(
      question,
      items,
      retry,
      signal,
      (input, emit) => generate(input, signal, emit),
      () => {
        if (!started) {
          begin(c, items === attached && !retry);
          started = true;
        }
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
    const parsed = request.safeParse(raw);
    if (!parsed.success) return;
    const a = parsed.data;
    if (a.type === "settings") {
      await settings();
      return;
    }
    if (a.type === "diagnoseAgent") {
      await workspace.diagnose();
      return;
    }
    if (!workspace.allowed("chat")) return;
    if (a.type === "configureAgent") {
      if (!active) await recover();
      return;
    }
    if (a.type === "task" || a.type === "implement") {
      const desired = a.type === "task" ? a.mode : "agent";
      const state = currentModes()[desired];
      if (state.state !== "Available") {
        notice = state.reason;
        publish();
        if (a.type !== "implement" || active || !(await recover())) return;
      }
    }
    if (a.type === "draft") {
      if (trusted() && chat?.data.active === a.id && !streaming)
        drafts.set(a.id, { text: a.text, mode: a.mode });
      return;
    }
    if (a.type === "ready") {
      ready = true;
      void refresh();
      if (chat || active || !trusted()) {
        publish();
        return;
      }
    }
    if (a.type === "stop") return stop();
    if (!trusted()) return;
    if (a.type === "refresh") {
      await refresh();
      return;
    }
    if (a.type === "hardware" || a.type === "models" || a.type === "activity") {
      await vscode.commands.executeCommand(
        a.type === "models"
          ? "kernivio.manageModels"
          : a.type === "hardware"
            ? "kernivio.hardware"
            : "kernivio.activity",
      );
      return;
    }
    if (a.type === "choose") {
      if (!active && !modelsBusy() && (await picker.choose()))
        workspace.reconnect();
      return;
    }
    await run(async (c, signal) => {
      switch (a.type) {
        case "ready":
          break;
        case "editPlan": {
          const source = c.session.turns[a.turn];
          if (
            revision !== a.revision ||
            source?.status !== "complete" ||
            !source.labels.includes("Plan · Conversation")
          )
            throw new ChatError("Plan changed. Review it again.");
          const edited = await vscode.window.showInputBox({
            title: "Edit plan · save without running tools",
            value: source.answer.replace(/\s+/g, " "),
            validateInput: (value) =>
              !value.trim() || Buffer.byteLength(value) > 1024
                ? "Enter a plan up to 1024 UTF-8 bytes."
                : undefined,
          });
          if (
            !edited ||
            signal.aborted ||
            revision !== a.revision ||
            !trusted()
          )
            return;
          safe(edited);
          source.answer = edited.trim();
          revision = randomUUID();
          await c.save();
          break;
        }
        case "implement":
        case "task": {
          if (attached.length)
            throw new ChatError(
              "Send attachments in Ask or remove them first.",
            );
          let approvedPlan: string | undefined;
          const mode = a.type === "task" ? a.mode : "agent";
          let text = a.type === "task" ? a.text : "";
          if (a.type === "implement") {
            const source = c.session.turns[a.turn];
            if (
              revision !== a.revision ||
              source?.status !== "complete" ||
              !source.labels.includes("Plan · Conversation")
            )
              throw new ChatError("Plan changed. Review it again.");
            let plan = source.answer;
            if (Buffer.byteLength(plan) > 1024) {
              const edited = await vscode.window.showInputBox({
                title: "Review and shorten the plan to 1024 bytes",
                value: plan.replace(/\s+/g, " "),
                validateInput: (value) =>
                  Buffer.byteLength(value) > 1024
                    ? "Shorten the plan"
                    : undefined,
              });
              if (!edited) return;
              plan = edited;
            }
            const spec = implementationRequest(source.question, plan);
            approvedPlan = spec.plan;
            text = spec.task;
          }
          if (mode === "plan") {
            safe(text);
            await c.send(
              text,
              [],
              false,
              signal,
              (input, emit) => {
                const last = input.at(-1)!;
                last.content =
                  "Propose a concise implementation plan only. No workspace access. " +
                  last.content;
                return generate(input, signal, emit);
              },
              () => {
                if (!streaming) begin(c);
                publish();
              },
            );
            const turn = c.session.turns.at(-1);
            if (turn?.status === "complete") {
              turn.labels.push("Plan · Conversation");
              c.forgetRetry();
              await c.save();
            }
            break;
          }
          if (mode === "edit" && currentModes().agent.state !== "Available") {
            if (currentModes().edit.state !== "Available")
              throw new ChatError("Verify editing first.");
            const snapshot = target();
            await checkFile(snapshot.doc);
            const body = bounded(snapshot.doc, snapshot.range);
            const input = messages(
              safe(text),
              [{ label: "Selection / " + snapshot.doc.languageId, body }],
              [],
              true,
            );
            begin(c);
            progress("Preparing a selection edit for review…");
            let answer = "";
            const result = await generate(
              input,
              signal,
              (t) => {
                answer += t;
              },
              "edit",
            );
            signal.throwIfAborted();
            notice = (await proposals.review(
              snapshot,
              answer,
              result.truncated,
            ))
              ? "Selection updated. Use Undo to revert."
              : "Edit rejected.";
            break;
          }
          if (
            !workspace.allowed("agent") ||
            currentModes()[mode].state !== "Available"
          )
            throw new ChatError(
              "Configure the workspace agent before starting a task.",
            );
          await workspaceTask(
            c,
            mode,
            text,
            workspace.runPanel,
            signal,
            () => {
              begin(c);
              progress("Planning locally…");
            },
            progress,
            (name) => {
              modelName = name;
              publish();
            },
            approvedPlan,
          );
          break;
        }
        case "copy":
        case "apply": {
          const turn = c.session.turns[a.turn];
          if (a.revision !== revision || turn?.status !== "complete")
            throw new ChatError(
              "Response changed. Choose a completed code block.",
            );
          const block = sections(turn.answer)[a.block];
          if (!block?.closed || !block.body.trim())
            throw new ChatError("Incomplete code block.");
          if (a.type === "copy") {
            await vscode.env.clipboard.writeText(block.body);
            notice = "Code copied.";
          } else {
            const snapshot = target();
            await checkFile(snapshot.doc);
            const applied = await proposals.review(
              snapshot,
              block.body,
              false,
              true,
            );
            notice = applied
              ? "Selection updated. Undo in the editor to revert."
              : "Edit rejected.";
          }
          break;
        }
        case "workspace":
        case "attach": {
          if (attached.length >= 5)
            throw new ChatError("Remove an attachment first.");
          const item =
            a.type === "attach"
              ? await capture(a.kind)
              : await workspace.excerpt(signal);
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
          drafts.delete(c.data.active);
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
  async function history() {
    await open();
    await run(async (c) => {
      const chosen = await vscode.window.showQuickPick(
        c.data.sessions.map((session) => ({
          label: session.turns[0]?.question.slice(0, 80) || "New conversation",
          id: session.id,
          description: session.id === c.data.active ? "Current" : "",
        })),
        { title: "Kernivio · Conversation history" },
      );
      if (!chosen || chosen.id === c.data.active || !trusted()) return;
      c.data.active = chosen.id;
      attached = [];
      activity = [];
      modelName = "";
      revision = randomUUID();
      await c.save();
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
            return await generate(
              input,
              signal,
              (part) => {
                answer += part;
              },
              "edit",
            );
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
    vscode.commands.registerCommand("kernivio.chat", open),
    vscode.commands.registerCommand("kernivio.openAgent", open),
    vscode.commands.registerCommand("kernivio.newConversation", async () => {
      await receive({ type: "new" });
      await open();
    }),
    vscode.commands.registerCommand("kernivio.history", history),
    vscode.commands.registerCommand("kernivio.settings", settings),
    vscode.commands.registerCommand("kernivio.selectModel", () =>
      receive({ type: "choose" }),
    ),
    vscode.commands.registerCommand("kernivio.stopGeneration", stop),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      attached = [];
      publish();
    }),
    ...(
      [...Object.keys(instructions), "edit", "inlineChat"] as Operation[]
    ).map((op) =>
      vscode.commands.registerCommand("kernivio." + op, () => inline(op)),
    ),
    { dispose: () => active?.abort() },
  );
  return {
    busy: () => !!active,
    proposals,
    refresh,
    resume: () => receive({ type: "ready" }),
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
              draftLength: chat
                ? drafts.get(chat.data.active)?.text.length
                : undefined,
              activity: activity.length,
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
