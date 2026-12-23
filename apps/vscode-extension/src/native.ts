import * as vscode from "vscode";
import { open, lstat, realpath } from "node:fs/promises";
import { X509Certificate } from "node:crypto";
import { relative } from "node:path";
import {
  nativeChat,
  nativeAvailability,
  InferenceError,
  type NativeTarget,
  type NativeBackend,
} from "@kernivio/inference-core";
import { safe } from "./context";
import { routing } from "./routing";
import { LocalResponse } from "./response";

function scope() {
  return {
    trusted: vscode.workspace.isTrusted,
    remote:
      !!vscode.env.remoteName ||
      !!vscode.workspace.workspaceFolders?.some(
        (f) => f.uri.scheme !== "file" || !!f.uri.authority,
      ),
  };
}
async function choose(title: string) {
  const file = (
    await vscode.window.showOpenDialog({
      title,
      canSelectMany: false,
      canSelectFolders: false,
      canSelectFiles: true,
      openLabel: "Select local file",
    })
  )?.[0];
  if (!file) return;
  if (file.scheme !== "file" || file.authority || /^[\\/]{2}/.test(file.fsPath))
    throw new InferenceError("Select a local file.");
  return file.fsPath;
}
async function configure(
  kind: NativeBackend,
  testing: boolean,
): Promise<NativeTarget | undefined> {
  if (kind === "llama.cpp") {
    const executable = testing
      ? process.env.KERNIVIO_FIXTURE_SERVER
      : await choose("Select the verified CPU llama-server.exe");
    if (!executable) return;
    const weights = testing
      ? process.env.KERNIVIO_FIXTURE_GGUF
      : await choose("Select the pinned Qwen2.5-Coder 0.5B GGUF");
    if (!weights) return;
    return { kind, executable, weights };
  }
  const port = await vscode.window.showInputBox({
    title: "Local HTTPS service on 127.0.0.1",
    prompt: "Port from 1024 to 65535",
    validateInput: (v) =>
      /^\d{4,5}$/.test(v) && Number(v) >= 1024 && Number(v) <= 65535
        ? undefined
        : "Invalid port",
  });
  if (!port) return;
  const model =
    kind === "mlx"
      ? "default_model"
      : await vscode.window.showInputBox({
          title: "Installed model alias",
          prompt: "Use a local alias without a path or URL.",
          validateInput: (v) =>
            /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(v)
              ? undefined
              : "Invalid model alias",
        });
  if (!model) return;
  const file = await choose(
    "Select the service's trusted public PEM certificate",
  );
  if (!file) return;
  if (!(await lstat(file)).isFile() || relative(await realpath(file), file))
    throw new InferenceError("Select a regular local certificate.");
  const handle = await open(file, "r");
  let certificate;
  try {
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead >= buffer.length)
      throw new InferenceError("Certificate too large.");
    certificate = buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
  const token = await vscode.window.showInputBox({
    title: "Local bearer token",
    password: true,
    prompt: "One request only. Never enter a cloud credential.",
    validateInput: (v) =>
      /^[A-Za-z0-9._~-]{24,256}$/.test(v)
        ? undefined
        : "Expected a 24 to 256 character local token.",
  });
  if (token) return { kind, model, port: Number(port), certificate, token };
  return undefined;
}

export function registerNative(
  context: vscode.ExtensionContext,
  busy: () => boolean,
) {
  let active: AbortController | undefined;
  let stage = "";
  let failure = "";
  const response = new LocalResponse("kernivio-native");
  const test =
    context.extensionMode === vscode.ExtensionMode.Test &&
    process.env.KERNIVIO_NATIVE_SMOKE === "1";
  async function run() {
    if (active || busy()) return false;
    failure = "";
    const controller = new AbortController();
    active = controller;
    const signal = controller.signal;
    const guard = () => {
      signal.throwIfAborted();
      const reason = nativeAvailability("compatible", scope());
      if (reason) throw new InferenceError(reason);
    };
    try {
      guard();
      stage = "Backend";
      const choice = await vscode.window.showQuickPick(
        (["llama.cpp", "mlx", "compatible"] as const).map((kind) => ({
          backend: kind,
          label:
            kind === "mlx"
              ? "MLX-LM"
              : kind === "compatible"
                ? "OpenAI-compatible local service"
                : "llama.cpp CPU",
          detail:
            nativeAvailability(kind, scope()) ??
            (kind === "llama.cpp"
              ? "Verified Windows package and GGUF. One offline process."
              : "Your authenticated loopback HTTPS service. No automatic downloads."),
        })),
        { title: "Native chat · select a local backend", ignoreFocusOut: true },
      );
      if (!choice) return false;
      const reason = nativeAvailability(choice.backend, scope());
      if (reason) throw new InferenceError(reason);
      const target = await configure(choice.backend, test);
      if (!target) return false;
      guard();
      stage = "Prompt";
      const prompt = await vscode.window.showInputBox({
        title: "One local message",
        prompt:
          "Only this text is sent. No workspace context, tools or history.",
        value: "Write a short JavaScript function that doubles a number.",
        validateInput: (text) => {
          try {
            if (Buffer.byteLength(safe(text)) <= 768) return undefined;
          } catch {
            /* Refuse sensitive input. */
          }
          return "Enter non-sensitive text up to 768 UTF-8 bytes.";
        },
      });
      if (!prompt) return false;
      guard();
      safe(prompt);
      const local = target.kind === "llama.cpp";
      const detail = local
        ? "Launch " +
          target.executable +
          " with " +
          target.weights +
          " on loopback, CPU only, 1024 tokens. Close after one reply."
        : "Send to your local service at https://127.0.0.1:" +
          target.port +
          "/v1/chat/completions using " +
          target.model +
          ". Verify offline operation and certificate SHA-256 " +
          new X509Certificate(target.certificate).fingerprint256;
      stage = "Approval";
      const selected = await vscode.window.showQuickPick(
        [
          {
            label: "Cancel",
            detail: "No process started or request sent.",
            approve: false,
          },
          {
            label: local
              ? "Start verified llama.cpp and send once"
              : "Trust this local service and send once",
            detail,
            approve: true,
          },
        ],
        {
          title: "Review native inference · " + choice.label,
          ignoreFocusOut: true,
        },
      );
      if (!selected?.approve) return false;
      guard();
      stage = "Inference";
      const reply = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Kernivio · " + choice.label + " · local chat",
          cancellable: true,
        },
        async (_, token) => {
          const cancel = token.onCancellationRequested(() =>
            controller.abort(),
          );
          try {
            return await routing(context).queue.run("chat", signal, () =>
              nativeChat(
                target,
                prompt,
                signal,
                scope,
                async () => selected.approve,
              ),
            );
          } finally {
            cancel.dispose();
          }
        },
      );
      guard();
      await response.open(
        reply.text + (reply.truncated ? "\n[Output limit reached]" : ""),
      );
      guard();
      return true;
    } catch (err) {
      failure = signal.aborted
        ? "Native chat cancelled."
        : err instanceof InferenceError
          ? err.message
          : "Local chat failed. Verify the selected files and local service.";
      void vscode.window.showInformationMessage(failure);
      return false;
    } finally {
      stage = "";
      active = undefined;
    }
  }
  const cancel = () => active?.abort();
  context.subscriptions.push(
    response,
    vscode.workspace.registerTextDocumentContentProvider(
      "kernivio-native",
      response,
    ),
    vscode.commands.registerCommand("kernivio.native", run),
    vscode.workspace.onDidChangeWorkspaceFolders(cancel),
    { dispose: cancel },
  );
  return {
    busy: () => !!active,
    stage: () => stage,
    failure: () => failure,
    cancel,
  };
}
