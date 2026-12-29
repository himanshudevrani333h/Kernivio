import * as vscode from "vscode";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createTools,
  runAgent,
  modelTurn,
  type Decide,
  type Mode,
  type Review,
} from "@kernivio/agent-core";
import { workspaceRoots } from "@kernivio/codebase-indexer";
import { sensitive } from "@kernivio/autocomplete-engine";
import { routing } from "./routing";
import { trusted } from "./context";
import {
  composePreset,
  presetSchema,
  presets,
  type Preset,
} from "@kernivio/chat-engine";
import type { registerSearch } from "./search";

export interface PanelRun {
  approvedPlan?: string;
  signal: AbortSignal;
  message: (kind: "plan" | "answer", text: string) => void;
  progress: (text: string) => void;
  model: (name: string) => void;
}
type Session = Awaited<ReturnType<typeof createTools>>;
const modes: Mode[] = ["ask", "plan", "edit", "agent", "debug"];

export function registerAgent(
  context: vscode.ExtensionContext,
  busy: (fromPanel?: boolean) => boolean,
  lookup: ReturnType<typeof registerSearch>["lookup"],
  agentReady: () => boolean,
  strategy: () => "native" | "structured" | null | undefined,
) {
  const logs: string[] = [];
  const checkpoints: Session[] = [];
  const changes = new vscode.EventEmitter<vscode.Uri>();
  const activityUri = vscode.Uri.parse("kernivio-agent:/Agent%20Activity.txt");
  const previews = new Map<string, string>();
  let active: AbortController | undefined;
  let generation = 0;
  let reviewing = false;
  function log(message: string) {
    logs.push(message);
    if (logs.length > 200) logs.shift();
    changes.fire(activityUri);
  }
  async function show() {
    if (!trusted()) return;
    const doc = await vscode.workspace.openTextDocument(activityUri);
    const editor = await vscode.window.showTextDocument(doc, {
      preview: false,
    });
    editor.revealRange(doc.lineAt(doc.lineCount - 1).range);
  }
  async function approve(review: Review, signal: AbortSignal) {
    if (signal.aborted || !trusted()) return false;
    const uri = vscode.Uri.parse(
      "kernivio-agent:/" + randomUUID() + "/Review.txt",
    );
    const command = review.kind === "command";
    const details = command
      ? "This runs local code. Permissions are limited, but this is not a sandbox.\nExternal effects cannot be rolled back. Reject if the code is untrusted.\n\n" +
        JSON.stringify(
          {
            cwd: review.cwd,
            executable: review.executable,
            arguments: review.args,
          },
          null,
          2,
        )
      : "Review the exact saved-file change. Each text value is JSON escaped. A null state means no file.\n\n" +
        JSON.stringify(review, null, 2);
    previews.set(uri.toString(), details);
    const token = new vscode.CancellationTokenSource();
    const abort = () => token.cancel();
    signal.addEventListener("abort", abort, { once: true });
    try {
      await vscode.window.showTextDocument(
        await vscode.workspace.openTextDocument(uri),
        { preview: true },
      );
      if (!trusted() || signal.aborted) return false;
      const yes = command ? "Run once" : "Apply to disk once";
      reviewing = true;
      const choice = await vscode.window.showQuickPick(
        ["Reject", yes],
        {
          title:
            "Kernivio · " +
            review.operation +
            " · review the full request before approving",
          ignoreFocusOut: true,
        },
        token.token,
      );
      return choice === yes && trusted() && !signal.aborted;
    } finally {
      reviewing = false;
      signal.removeEventListener("abort", abort);
      token.dispose();
      previews.delete(uri.toString());
      const tabs = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .filter(
          (tab) =>
            tab.input instanceof vscode.TabInputText &&
            tab.input.uri.toString() === uri.toString(),
        );
      if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
    }
  }
  async function createSession(mode: Mode, index: number) {
    const folders = vscode.workspace.workspaceFolders;
    if (
      !trusted() ||
      !folders?.[index] ||
      folders.some((f) => f.uri.scheme !== "file" || f.uri.authority)
    )
      throw Error("Local folders required");
    const epoch = generation;
    const roots = await workspaceRoots(folders.map((f) => f.uri.fsPath));
    const session = Symbol();
    const windows = process.platform === "win32";
    const programs = process.env.ProgramFiles ?? "C:\\Program Files";
    return createTools({
      paths: [roots[index]!],
      scope: () => ({
        session,
        mode,
        roots: [0],
        local: !vscode.env.remoteName,
        trusted: trusted() && epoch === generation,
      }),
      clean: (absolute) =>
        !vscode.workspace.textDocuments.some(
          (doc) =>
            doc.uri.scheme === "file" &&
            doc.isDirty &&
            relative(absolute, doc.fileName) === "",
        ),
      approve,
      git: windows ? join(programs, "Git", "cmd", "git.exe") : "/usr/bin/git",
      node: windows ? join(programs, "nodejs", "node.exe") : "/usr/bin/node",
      diagnostics: async (absolute) =>
        JSON.stringify(
          vscode.languages
            .getDiagnostics(vscode.Uri.file(absolute))
            .slice(0, 10)
            .map((d) => ({
              line: d.range.start.line + 1,
              severity: d.severity,
              message: d.message.slice(0, 200),
            })),
        ),
      lookup: async (call, signal) =>
        JSON.stringify(
          (
            await lookup(
              call.tool === "symbols" ? "symbols" : "keywords",
              call.query,
              signal,
              index,
            )
          ).map(({ label, path, line, offset }) => ({
            label,
            path,
            line,
            offset,
          })),
        ),
    });
  }
  async function model(signal: AbortSignal, panel?: PanelRun): Promise<Decide> {
    signal.throwIfAborted();
    const provider = routing(context);
    let last = "";
    return async (turn, abort) => {
      if (!trusted()) throw Error("Trust changed");
      if (!agentReady()) throw Error("Agent verification expired");
      const { prompt, format } = modelTurn(turn);
      if (strategy() === "native" && turn.step > 0)
        return provider.toolAction(
          prompt,
          format,
          abort,
          (route) => {
            panel?.model(route.model.name);
          },
          turn.feedback,
        );
      if (strategy() !== "structured" && strategy() !== "native")
        throw Error("Agent strategy not verified");
      let reply = "";
      const generation = await provider.chat(
        turn.step === 0 ? "plan" : "agent",
        [{ role: "user", content: prompt }],
        abort,
        (s) => {
          reply += s;
        },
        format,
        (route) => {
          if (route.model.name !== last) {
            last = route.model.name;
            panel?.model(last);
            log("Local model: " + last);
          }
        },
      );
      if (generation.truncated) throw Error("Truncated decision");
      return reply;
    };
  }
  async function start(
    mode: Mode,
    index: number,
    task: string,
    fixture?: Decide,
    panel?: PanelRun,
  ) {
    if (
      active ||
      busy(!!panel) ||
      !trusted() ||
      (!fixture && !agentReady()) ||
      !modes.includes(mode) ||
      sensitive.test(task)
    )
      throw Error("Unavailable");
    if (checkpoints.length >= 10 && ["edit", "agent"].includes(mode))
      throw Error("Checkpoint capacity");
    const controller = new AbortController();
    active = controller;
    const cancelPanel = () => controller.abort();
    panel?.signal.addEventListener("abort", cancelPanel, { once: true });
    let tools: Session | undefined;
    try {
      log(
        "\n━━ " +
          mode.toUpperCase() +
          " · " +
          new Date().toLocaleTimeString() +
          " ━━",
      );
      panel?.signal.throwIfAborted();
      if (!panel) await show();
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          cancellable: true,
          title: "Kernivio · " + mode,
        },
        async (progress, token) => {
          const cancel = token.onCancellationRequested(() =>
            controller.abort(),
          );
          try {
            const session = await createSession(mode, index);
            tools = session;
            const decide = fixture ?? (await model(controller.signal, panel));
            return await runAgent({
              mode,
              task,
              sequential: !fixture,
              ...(panel?.approvedPlan
                ? { approvedPlan: panel.approvedPlan }
                : {}),
              signal: controller.signal,
              decide,
              ...(panel ? { onMessage: panel.message } : {}),
              invoke: async (raw, signal) => {
                if (!fixture && !agentReady())
                  throw Error("Agent verification expired");
                panel?.progress("Checking tool request and permissions…");
                const outcome = await session.invoke(raw, signal);
                panel?.progress(
                  outcome.tool +
                    " · " +
                    outcome.status +
                    (outcome.exit === undefined
                      ? ""
                      : " · exit " + outcome.exit),
                );
                if (outcome.status === "executed")
                  log(
                    "Process output (untrusted): " +
                      JSON.stringify(outcome.text),
                  );
                return outcome;
              },
              activity: (text) => {
                log(text.replace(/\r?\n/g, "\n    "));
                if (!text.startsWith("Model"))
                  progress.report({ message: text });
              },
            });
          } finally {
            cancel.dispose();
          }
        },
      );
    } finally {
      if (tools?.checkpoints().length) {
        checkpoints.push(tools);
        log(
          "Changes recorded. Use Kernivio: Roll Back Agent Change before closing the window.",
        );
      }
      active = undefined;
      panel?.signal.removeEventListener("abort", cancelPanel);
      if (!panel && trusted()) await show();
    }
  }
  const presetKey = "kernivio.agentPresets.v1";
  async function loadPresets() {
    return presets.parse(
      JSON.parse((await context.secrets.get(presetKey)) ?? "[]"),
    );
  }
  async function savePreset(input: Preset) {
    const item = presetSchema.parse(input);
    if (!trusted() || sensitive.test(item.name + composePreset(item)))
      throw Error("Invalid preset");
    const list = await loadPresets();
    if (list.some((p) => p.name === item.name)) throw Error("Duplicate preset");
    await context.secrets.store(
      presetKey,
      JSON.stringify(presets.parse([...list, item])),
    );
  }
  async function manage() {
    if (!trusted() || active || busy()) return;
    try {
      const list = await loadPresets();
      const choice = await vscode.window.showQuickPick(
        [
          { label: "Create agent profile", item: undefined },
          ...list.map((item) => ({
            label: item.name,
            description: item.mode,
            detail: item.instructions + " · " + item.prompt,
            item,
          })),
        ],
        {
          title:
            "Local agent profiles · select to reuse a prompt or remove a profile",
        },
      );
      if (!choice) return;
      if (choice.item) {
        const action = await vscode.window.showQuickPick(
          ["Review task", "Remove profile"],
          { title: choice.item.name + " · " + choice.item.mode },
        );
        if (action === "Review task") {
          await prompt(choice.item);
          return;
        }
        if (
          action === "Remove profile" &&
          (await vscode.window.showWarningMessage(
            "Remove " + choice.item.name + "?",
            { modal: true },
            "Remove",
          )) === "Remove"
        )
          await context.secrets.store(
            presetKey,
            JSON.stringify(list.filter((p) => p !== choice.item)),
          );
        return;
      }
      const name = await vscode.window.showInputBox({
        title: "New profile name · unique, up to 48 characters",
      });
      if (!name) return;
      const selected = await vscode.window.showQuickPick(modes, {
        title: "Default mode · permissions still apply",
      });
      const mode = modes.find((m) => m === selected);
      if (!mode) return;
      const instructions = await vscode.window.showInputBox({
        title: "Custom instructions · up to 240 characters, no credentials",
      });
      if (!instructions) return;
      const task = await vscode.window.showInputBox({
        title: "Reusable prompt · up to 240 characters",
      });
      if (!task) return;
      await savePreset({ name, mode, instructions, prompt: task });
      void vscode.window.showInformationMessage(
        "Profile saved. Run Kernivio: Agent Profiles to reuse it.",
      );
    } catch {
      void vscode.window.showWarningMessage(
        "Profile unavailable. Check for duplicates, credentials, length (512 bytes combined), storage or the 20-profile limit.",
      );
    }
  }
  async function prompt(profile?: Preset) {
    if (!agentReady()) {
      if (
        (await vscode.window.showWarningMessage(
          "This model has not passed workspace agent verification.",
          "Configure Agent mode",
        )) === "Configure Agent mode"
      )
        await vscode.commands.executeCommand("kernivio.configureAgent");
      return;
    }
    if (
      active ||
      busy() ||
      !trusted() ||
      !vscode.workspace.workspaceFolders?.length
    ) {
      void vscode.window.showWarningMessage(
        "Open a trusted local workspace and finish other Kernivio operations first.",
      );
      return;
    }
    const selected =
      profile?.mode ??
      (await vscode.window.showQuickPick(modes, {
        title: "Agent mode · Ask and Plan are read-only",
      }));
    const mode = modes.find((value) => value === selected);
    if (!mode) return;
    const folder =
      vscode.workspace.workspaceFolders.length === 1
        ? vscode.workspace.workspaceFolders[0]
        : await vscode.window.showWorkspaceFolderPick({
            placeHolder: "Choose one root for this run",
          });
    if (!folder) return;
    const task = await vscode.window.showInputBox({
      ...(profile ? { value: composePreset(profile).replace("\n", " ") } : {}),
      title: "Kernivio · " + mode + " · " + folder.name,
      prompt:
        "Saved file excerpts and tool observations may go to local Ollama. Each change and process needs approval.",
      validateInput: (t) =>
        !t.trim() || Buffer.byteLength(t) > 512 || sensitive.test(t)
          ? "Use a short task without credentials (512 UTF-8 bytes maximum)."
          : undefined,
    });
    if (
      !task ||
      vscode.workspace.workspaceFolders?.[folder.index]?.uri.toString() !==
        folder.uri.toString()
    )
      return;
    try {
      await start(mode, folder.index, task);
    } catch {
      void vscode.window.showWarningMessage(
        "Session unavailable. Check workspace, installed local model and checkpoint capacity.",
      );
    }
  }
  async function undo(session: Session, index: number) {
    if (active || busy() || !trusted()) return;
    const controller = new AbortController();
    active = controller;
    try {
      const status = await session.rollback(
        index,
        AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
      );
      if (!session.checkpoints().length)
        checkpoints.splice(checkpoints.indexOf(session), 1);
      log("Rollback: " + status);
      if (status === "conflict")
        void vscode.window.showWarningMessage(
          "Rollback blocked. Check concurrent edits and newer checkpoints.",
        );
      return status;
    } finally {
      active = undefined;
    }
  }
  async function rollback() {
    if (active || !trusted()) return;
    const choices = checkpoints
      .flatMap((session, n) =>
        session.checkpoints().map((item) => ({
          label: item.operation + " · " + item.paths.join(" → "),
          description: "Run " + (n + 1),
          session,
          index: item.index,
        })),
      )
      .reverse();
    if (!choices.length) {
      void vscode.window.showInformationMessage(
        "No agent checkpoints in this window.",
      );
      return;
    }
    const pick = await vscode.window.showQuickPick(choices, {
      title: "Select one change to review for rollback",
    });
    if (pick)
      try {
        await undo(pick.session, pick.index);
      } catch {
        void vscode.window.showWarningMessage("Checkpoint unavailable.");
      }
  }
  function reset() {
    generation++;
    active?.abort();
    checkpoints.length = 0;
    logs.length = 0;
    changes.fire(activityUri);
  }
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider("kernivio-agent", {
      onDidChange: changes.event,
      provideTextDocumentContent: (uri) =>
        trusted()
          ? uri.toString() === activityUri.toString()
            ? logs.join("\n")
            : previews.get(uri.toString())
          : undefined,
    }),
    vscode.commands.registerCommand("kernivio.agent", () => prompt()),
    vscode.commands.registerCommand("kernivio.profiles", manage),
    vscode.commands.registerCommand("kernivio.activity", show),
    vscode.commands.registerCommand("kernivio.rollback", rollback),
    vscode.workspace.onDidChangeWorkspaceFolders(reset),
    { dispose: reset },
    changes,
  );
  return {
    busy: () => !!active,
    runPanel: (
      mode: Exclude<Mode, "ask">,
      index: number,
      task: string,
      panel: PanelRun,
    ) => start(mode, index, task, undefined, panel),
    test:
      context.extensionMode === vscode.ExtensionMode.Test
        ? {
            start,
            savePreset,
            loadPresets,
            reviewing: () => reviewing,
            undo: (index: number) => undo(checkpoints.at(-1)!, index),
            cancel: () => active?.abort(),
            count: () => checkpoints.at(-1)?.checkpoints().length ?? 0,
          }
        : undefined,
  };
}
