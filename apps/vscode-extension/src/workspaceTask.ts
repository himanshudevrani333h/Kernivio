import * as vscode from "vscode";
import {
  ChatError,
  type Conversations,
  type Turn,
} from "@kernivio/chat-engine";
import type { registerAgent } from "./agent";
import { safe, trusted } from "./context";
import type { Mode } from "./panel";

export async function workspaceTask(
  c: Conversations,
  mode: Exclude<Mode, "ask">,
  text: string,
  run: ReturnType<typeof registerAgent>["runPanel"],
  signal: AbortSignal,
  begin: () => void,
  progress: (text: string) => void,
  model: (name: string) => void,
  approvedPlan?: string,
) {
  safe(text);
  if (approvedPlan) safe(approvedPlan);
  if (Buffer.byteLength(text) > 512)
    throw new ChatError("Shorten this task to 512 UTF-8 bytes.");
  const roots = vscode.workspace.workspaceFolders;
  if (!roots?.length)
    throw new ChatError("Open a trusted local folder for workspace tasks.");
  const folder =
    roots.length === 1
      ? roots[0]
      : await vscode.window.showWorkspaceFolderPick({
          placeHolder: "Choose the workspace folder for this run",
        });
  if (!folder) return;
  const label = mode[0]!.toUpperCase() + mode.slice(1);
  const choice = await vscode.window.showQuickPick(
    [
      { label: "Cancel" },
      {
        label: "Start " + label,
        description: folder.name,
        detail: approvedPlan ? text + " · " + approvedPlan : text,
      },
    ],
    {
      title:
        label +
        " · Saved excerpts can go to local Ollama. Changes and processes require approval.",
      ignoreFocusOut: true,
    },
  );
  if (!choice || choice.label === "Cancel") return;
  if (
    !trusted() ||
    signal.aborted ||
    vscode.workspace.workspaceFolders?.[folder.index]?.uri.toString() !==
      folder.uri.toString()
  )
    throw new ChatError("Workspace changed. Start again.");
  // Use the existing encrypted transcript format. No tool output, process logs
  // or credentials are copied into the chat. A task must never auto-retry.
  const turn: Turn = {
    question: text,
    labels: [label + " · Workspace"],
    answer: "",
    status: "stopped",
  };
  c.forgetRetry();
  c.session.turns.push(turn);
  if (c.session.turns.length > 20) c.session.turns.shift();
  begin();
  try {
    const result = await run(mode, folder.index, text, {
      signal,
      ...(approvedPlan ? { approvedPlan } : {}),
      model,
      progress,
      message(kind, value) {
        turn.answer = kind === "plan" ? "**Proposed plan**\n" + value : value;
        progress(kind === "plan" ? "Plan received" : "Response received");
      },
    });
    const outcome =
      result.reason +
      " · " +
      result.steps +
      " tools · " +
      result.edits +
      " edits · " +
      result.passed +
      " reported test passes";
    turn.status =
      result.reason === "finished"
        ? "complete"
        : result.reason === "cancelled"
          ? "stopped"
          : "failed";
    progress(outcome);
    turn.labels.push(outcome);
    if (turn.status === "failed")
      throw new ChatError(
        "Task ended (" + result.reason + "). Check Agent Activity for details.",
      );
  } catch (error) {
    if (!signal.aborted) turn.status = "failed";
    if (error instanceof ChatError) throw error;
    throw new ChatError(
      "Workspace task unavailable. Check the model, workspace and checkpoint capacity.",
    );
  } finally {
    await c.save();
  }
}
