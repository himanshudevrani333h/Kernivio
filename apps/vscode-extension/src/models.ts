import { LocalResponse } from "./response";
import { routing } from "./routing";
import * as vscode from "vscode";
import { profile, sampleMemory } from "@kernivio/hardware-profiler";
import {
  Ollama,
  InferenceError,
  MiB,
  requiredDisk,
  recommend,
  routes,
} from "@kernivio/inference-core";
import { statfs } from "node:fs/promises";
import { isAbsolute } from "node:path";

const size = (bytes: number) => Math.ceil(bytes / MiB) + " MiB";
async function disk(home: number | null) {
  const path = process.env.OLLAMA_MODELS;
  if (!path) return home;
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) return null;
  return statfs(path)
    .then((s) => s.bavail * s.bsize)
    .catch(() => null);
}
export function registerModels(
  context: vscode.ExtensionContext,
  chatBusy: () => boolean,
  refresh: () => void,
) {
  const provider = new Ollama();
  const stream = new LocalResponse();
  let active: AbortController | undefined;
  async function setup() {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
      void vscode.window.showWarningMessage(
        "Open a trusted local window to use local AI.",
      );
      return;
    }
    if (active || chatBusy()) {
      void vscode.window.showInformationMessage(
        "A local AI operation is already running.",
      );
      return;
    }
    const controller = new AbortController();
    active = controller;
    const signal = controller.signal;
    async function progress<T>(
      title: string,
      work: (report: (message: string) => void) => Promise<T>,
    ) {
      return vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title,
          cancellable: true,
        },
        async (p, token) => {
          const listener = token.onCancellationRequested(() =>
            controller.abort(),
          );
          try {
            return await routing(context).queue.run("setup", signal, () =>
              work((message) => p.report({ message })),
            );
          } finally {
            listener.dispose();
          }
        },
      );
    }
    try {
      let state;
      for (;;) {
        try {
          state = await progress("Checking local Ollama", () =>
            provider.inspect(signal),
          );
          break;
        } catch {
          signal.throwIfAborted();
          const action = await vscode.window.showWarningMessage(
            "Ollama is unavailable at 127.0.0.1:11434. Open Ollama and retry, or use Kernivio: Start Setup for guided setup.",
            { modal: true },
            "Retry",
            "Open official download page",
          );
          if (!action) return;
          if (action === "Open official download page")
            await vscode.env.openExternal(
              vscode.Uri.parse("https://ollama.com/download"),
            );
        }
      }
      const hardware = await progress("Checking local resources", () =>
        profile("local", signal),
      );
      const space = await disk(hardware.homeDiskFreeBytes);
      const timings = context.globalState.get<Record<string, number>>(
        "kernivio.timings",
        {},
      );
      const choices = routes(
        { ...hardware, homeDiskFreeBytes: space },
        state,
        timings,
      );
      const pin = context.globalState.get<string>("kernivio.pin");
      const suggested = recommend(
        { ...hardware, homeDiskFreeBytes: space },
        state,
        { timings },
        space ?? undefined,
        context.globalState.get("kernivio.setupGoal") === "agent"
          ? "agent"
          : "custom",
      )[0]?.route.model;
      const best =
        choices.find((c) => !c.reason && c.model.digest === pin) ??
        choices.find((c) => !c.reason && c.model === suggested) ??
        choices.find((c) => !c.reason);
      const items = choices.map((choice) => ({
        label: choice.model.name,
        description:
          choice.reason ??
          (choice === best
            ? choice.model.digest === pin
              ? "Pinned"
              : "Recommended"
            : "Manual choice"),
        detail:
          (choice.installed
            ? "Installed"
            : "Download " + size(choice.model.bytes)) +
          " | " +
          (choice.reason ?? choice.explanation) +
          " | estimated " +
          size(choice.estimate) +
          " | available RAM needed " +
          size(choice.required) +
          (choice.latency !== null
            ? " | ~" + Math.round(choice.latency) + " ms for 64 tokens"
            : ""),
        choice,
      }));
      const pick = await vscode.window.showQuickPick(
        items.sort(
          (a, b) => Number(b.choice === best) - Number(a.choice === best),
        ),
        {
          title: "Ollama " + state.version + " - Local models",
          placeHolder: "Select a model to set up, test or manage",
        },
      );
      if (!pick) return "cancelled";
      const { model, installed, reason, warm, replaceDigest } = pick.choice;
      if (installed) {
        const action = await vscode.window.showQuickPick(
          ["Use model", warm ? "Unload from memory" : "Delete local model"],
          { title: model.name },
        );
        if (!action) return "cancelled";
        if (action === "Delete local model") {
          const accepted = await vscode.window.showWarningMessage(
            "Delete " + model.name + " from local Ollama?",
            {
              modal: true,
              detail:
                "Revision " +
                model.digest +
                ". Other applications may use this model. Restoring it may require another download.",
            },
            "Delete model",
          );
          if (accepted) {
            await routing(context).queue.run("setup", signal, () =>
              provider.remove(model, model.digest, signal),
            );
            if (pin === model.digest)
              await context.globalState.update("kernivio.pin", undefined);
            void vscode.window.showInformationMessage("Deleted " + model.name);
          }
          return;
        }
        if (action === "Unload from memory") {
          await routing(context).queue.run("setup", signal, () =>
            provider.unload(model, signal),
          );
          void vscode.window.showInformationMessage(
            "Unload requested for " + model.name,
          );
          return;
        }
      }
      if (reason) {
        const message =
          reason === "Insufficient free memory."
            ? reason +
              " Close unused applications or unload an idle model, then run Kernivio: Set Up Local AI again."
            : reason;
        void vscode.window.showErrorMessage(message);
        return { status: "blocked", reason };
      }
      if (!installed) {
        const answer = await vscode.window.showInformationMessage(
          replaceDigest
            ? "Replace existing " +
                model.name +
                " revision " +
                replaceDigest +
                " with " +
                model.digest +
                "? This changes the local tag for all applications."
            : "Download " + model.name + " from the Ollama registry?",
          {
            modal: true,
            detail:
              model.license +
              " / " +
              model.quantization +
              " / " +
              size(model.bytes) +
              " download. Allow " +
              size(requiredDisk(model)) +
              " disk; " +
              size(space ?? 0) +
              " available on estimated model volume. A custom service may use another volume. A short local benchmark follows verification.",
          },
          replaceDigest ? "Replace and benchmark" : "Download and benchmark",
        );
        if (!answer) return;
        await progress("Installing " + model.name, (report) =>
          provider.install(model, space, true, signal, report, replaceDigest),
        );
      }
      const ensureFit = async () => {
        const inventory = await provider.inspect(signal);
        const memory = await sampleMemory();
        signal.throwIfAborted();
        const fresh = routes(
          { ...hardware, freeBytes: memory.free, ramBytes: memory.total },
          inventory,
        ).find((c) => c.model === model);
        if (!fresh?.installed || fresh.reason)
          throw new InferenceError(
            fresh?.reason ?? "The installed model changed. Check again.",
          );
      };
      const benchmark = async () => {
        await ensureFit();
        const b = await progress("Benchmarking " + model.name, () =>
          provider.run(
            {
              hardware,
              modelRevision: model.digest,
              backend: model.backend,
              contextTokens: model.context,
              quantization: model.quantization,
            },
            signal,
          ),
        );
        await context.globalState.update("kernivio.timings", {
          ...timings,
          [model.digest]: b.ttftMs + 64000 / b.generationTokensPerSecond,
        });
        void vscode.window.showInformationMessage(
          "First token " +
            Math.round(b.ttftMs) +
            " ms | load " +
            Math.round(b.loadMs) +
            " ms | prefill " +
            b.prefillTokensPerSecond.toFixed(1) +
            " tok/s | generation " +
            b.generationTokensPerSecond.toFixed(1) +
            " tok/s",
        );
      };
      if (!installed) await benchmark();
      const action = await vscode.window.showQuickPick(
        [
          "Stream test response",
          "Benchmark",
          pin === model.digest ? "Clear pin" : "Pin as preferred model",
        ],
        { title: model.name + " - local only" },
      );
      if (!action) return "cancelled";
      if (action === "Benchmark") return await benchmark();
      if (action !== "Stream test response") {
        await context.globalState.update("kernivio.profile", undefined);
        await context.globalState.update(
          "kernivio.pin",
          action === "Clear pin" ? undefined : model.digest,
        );
        return;
      }
      const prompt = await vscode.window.showInputBox({
        title: "Local inference test",
        prompt:
          "Only this prompt goes to local Ollama. Output opens in a read-only local document.",
        value: "Write a short Python function to add two integers.",
      });
      if (!prompt) return "cancelled";
      await ensureFit();
      await stream.open();
      const final = await progress("Generating locally", () =>
        provider.generate(model, prompt, signal, (text) => stream.append(text)),
      );
      stream.append(final.truncated ? "\n[Output limit reached]\n" : "\n");
      return "streamed";
    } catch (error) {
      if (signal.aborted)
        void vscode.window.showInformationMessage(
          "Local AI operation cancelled.",
        );
      else
        void vscode.window.showErrorMessage(
          error instanceof InferenceError
            ? error.message
            : "Local operation failed. Check Ollama, storage and connectivity for downloads. Retry setup to resume supported pulls.",
        );
      return signal.aborted ? "cancelled" : "failed";
    } finally {
      active = undefined;
      refresh();
    }
  }
  context.subscriptions.push(
    stream,
    vscode.workspace.registerTextDocumentContentProvider(
      "kernivio-response",
      stream,
    ),
    vscode.commands.registerCommand("kernivio.models", setup),
    vscode.commands.registerCommand("kernivio.manageModels", setup),
    { dispose: () => active?.abort() },
  );
  return () => active !== undefined;
}
