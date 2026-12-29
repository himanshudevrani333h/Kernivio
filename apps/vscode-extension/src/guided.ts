import { outcomeReason } from "./modes";
import { sampleMemory } from "@kernivio/hardware-profiler";
import { deflateSync, crc32 } from "node:zlib";
export { probeAgent } from "@kernivio/agent-core";

import {
  registry,
  recommend,
  supported,
  inventoryOf,
  setupProgress,
  MiB,
  embeddingModel,
  visionModel,
  type OnboardingState,
  type RoutePolicy,
  type RoleProof,
} from "@kernivio/inference-core";
import { type SetupPanel } from "./setupPanel";

export function presentation(
  progress = setupProgress(),
  page: SetupPanel["page"] = "welcome",
  message = "",
): SetupPanel {
  return {
    type: "setupState",
    page,
    message,
    steps: progress.steps,
    candidates: [],
    agent: false,
    optional: false,
    canInstall: false,
    detail: [],
  };
}
export async function outcome(
  state: OnboardingState,
  policy: RoutePolicy,
  proof?: RoleProof,
  goal: NonNullable<SetupPanel["goal"]> = "agent",
  recent: RoleProof[] = [],
): Promise<SetupPanel> {
  const p = setupProgress(state);
  const panel = presentation(
    p,
    "error",
    "This check was interrupted. Check again to refresh local information.",
  );
  panel.operationId = state.operationId;
  panel.goal = goal;
  if (state.phase === "failed")
    panel.message =
      "The system scan failed. Check hardware information and retry.";
  if (state.phase === "cancelled" || state.phase === "runtime_cancelled")
    panel.message = "Setup was cancelled. Your existing files are unchanged.";
  if (p.assessment && "hardware" in state && state.hardware) {
    const h = state.hardware;
    panel.detail.push(
      h.platform +
        " · " +
        h.architecture +
        " · " +
        (h.threads ?? "unknown") +
        " logical CPUs",
      ...(h.details
        ? [
            "OS " +
              h.details.release +
              " · " +
              (h.details.physicalCores ?? "unknown") +
              " physical cores",
          ]
        : []),
      (h.freeBytes === null
        ? "Unknown"
        : Math.floor(h.freeBytes / MiB) + " MiB") +
        " available RAM · " +
        (h.unified ? "unified memory" : "no GPU credit assumed"),
    );
  }
  const runtime = p.runtime;
  if (!runtime) {
    if (state.phase === "memory_checked")
      panel.message =
        "System analysis saved. Check again to find local Ollama and models.";
    return panel;
  }
  if (runtime.status !== "online") {
    if (
      runtime.status === "unreachable" &&
      ["win32", "darwin", "linux"].includes(process.platform)
    ) {
      panel.guide =
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "mac"
            : "linux";
      panel.canInstall = supported && !runtime.executableHint;
      panel.message = runtime.executableHint
        ? "Ollama appears to be installed. Open it to continue with private, local AI."
        : "Ollama runs your coding model privately on this computer. If you already have it, open it now.";
      return panel;
    }
    panel.message =
      runtime.status === "incompatible"
        ? "Another or incompatible service answered on port 11434. Check the local Ollama service before retrying."
        : runtime.status === "unresponsive"
          ? "Ollama did not respond in time. Check the local service and retry."
          : runtime.executableHint
            ? "An Ollama executable was found. Open Ollama and check again."
            : "No local Ollama service answered. Open Ollama or set up a local runtime.";
    panel.detail.push(
      "127.0.0.1:11434 · ownership unknown",
      "No other process was stopped or changed.",
    );
    return panel;
  }
  const available = inventoryOf(runtime);
  if (!("hardware" in state) || !state.hardware) return panel;
  const memory = await sampleMemory();
  panel.detail[panel.detail.length - 1] =
    Math.floor(memory.free / MiB) +
    " MiB available RAM · " +
    memory.source +
    " · " +
    (state.hardware.unified ? "unified memory" : "no GPU credit assumed");
  const current = {
    ...state.hardware,
    ramBytes: memory.total,
    freeBytes: memory.free,
  };
  const choices = recommend(
    current,
    available,
    policy,
    undefined,
    goal,
    recent,
  );
  let matches = choices.filter((m) => m.installed);
  const fallback = goal === "agent" && !matches.length;
  if (fallback)
    matches = recommend(
      current,
      available,
      policy,
      undefined,
      "plan",
      recent,
    ).filter((m) => m.installed);
  if (goal === "agent" && choices[0] && !choices[0].installed)
    panel.detail.push(
      "Agent candidate · " +
        choices[0].route.model.name +
        " · " +
        Math.ceil(choices[0].downloadBytes / MiB) +
        " MiB download via Manage models. Verify locally before use.",
    );
  if (fallback && matches.length)
    panel.detail.push(
      "Limited option · Insufficient memory for the installed model’s agent context. Ask and Plan can be checked separately. Free memory to retry Agent.",
    );
  const routes = matches.map((m) => m.route);
  if (matches[0])
    panel.detail.push(
      "Coding and autocomplete · " +
        matches[0].tier +
        " · " +
        matches[0].confidence +
        " · 0 bytes to download",
    );
  panel.detail.push(
    "Ollama " + runtime.version + " · 127.0.0.1:11434",
    runtime.installed.length +
      " matching revisions · " +
      runtime.rejected +
      " other entries excluded",
  );
  if (
    state.phase === "evaluated" &&
    proof?.chat &&
    proof.digest === state.choice
  ) {
    panel.page = "complete";
    panel.message =
      registry.find((m) => m.digest === proof.digest)!.name +
      " · Ollama " +
      runtime.version;
    panel.detail = [
      "Storage · existing Ollama location, path unconfirmed",
      "First token · " + proof.firstTokenMs + " ms",
      "Chat verified · " + proof.responseMs + " ms",
      proof.autocomplete
        ? "Autocomplete verified · " + proof.insertionMs + " ms"
        : "Autocomplete unavailable",
      proof.agent ? "Workspace agent verified" : "Workspace agent unavailable",
      proof.embeddings ? "Embeddings verified" : "Embeddings unavailable",
      proof.vision ? "Image input verified" : "Image input unavailable",
    ];
    const timing = proof.timings;
    if (timing?.loadMs != null)
      panel.detail.push("Model load · " + timing.loadMs + " ms");
    if (timing?.promptRate != null)
      panel.detail.push(
        "Prompt processing · " + timing.promptRate + " tokens/s",
      );
    if (timing?.generationRate != null)
      panel.detail.push("Generation · " + timing.generationRate + " tokens/s");
    if ((proof.firstTokenMs ?? 0) > 10000)
      panel.detail.push(
        "This response started slowly. Consider a smaller model or free memory before switching.",
      );
    panel.agent = proof.agent && !!proof.evidence?.strategy;
    panel.limited =
      goal === "agent"
        ? !panel.agent
        : goal === "suggest" && !proof.autocomplete;
    panel.limitation = panel.limited
      ? goal === "agent"
        ? outcomeReason(proof)
        : "Inline completion did not pass verification. Retry or use chat only."
      : undefined;
    panel.detail.push(
      "Ask and Plan · Ready",
      proof.evidence?.code
        ? "Edit · Reviewed replacement available"
        : "Edit · Verification required",
      panel.agent
        ? "Agent and Debug · " + proof.evidence!.strategy + " tools verified"
        : "Agent and Debug · " + outcomeReason(proof),
    );
    if (panel.limited && routes.some((r) => r.model.digest !== proof.digest))
      panel.detail.push(
        "Another installed option · " +
          routes.find((r) => r.model.digest !== proof.digest)!.model.name,
      );
    return panel;
  }
  if (state.phase === "evaluated" && !proof && state.proof.chat) {
    panel.steps[7]!.status = "action required";
  }
  if (!routes.length) {
    if (policy.pin || policy.profile === "advanced") {
      const alternatives = recommend(
        current,
        available,
        { profile: "balanced" },
        undefined,
        goal,
        recent,
      );
      if (
        alternatives.some(
          (c) =>
            c.installed ||
            !choices.some((choice) => choice.route.model === c.route.model),
        )
      ) {
        panel.resetPreference = true;
        panel.message = alternatives.some((c) => c.installed)
          ? "Your saved preference excludes an installed model that fits. Switch to automatic selection to review it."
          : "Your saved preference is unavailable. Automatic selection can suggest another download.";
        return panel;
      }
    }
    panel.message = !registry.some((m) => runtime.installed.includes(m.digest))
      ? choices[0]
        ? "Ollama is ready. Open Manage models to review " +
          choices[0].route.model.name +
          " (" +
          Math.ceil(choices[0].downloadBytes / MiB) +
          " MiB). Download requires approval."
        : "Ollama is ready. No matching model fits the current checks. Review memory and available models."
      : "No installed model fits the current resource and compatibility checks. Close unused apps and check again, or review Manage models.";
    return panel;
  }
  if (state.phase === "discovered") {
    panel.steps[1]!.status = "completed";
    panel.steps[3]!.status = "action required";
    panel.steps[3]!.reason = "Choose a model to verify locally";
  }
  panel.page = "choose";
  panel.message =
    state.phase === "verification_stopped"
      ? "Verification stopped. Check memory and the installed model before trying again."
      : state.phase === "evaluated" && !state.proof.chat
        ? "The chat test failed. Choose another model or retry."
        : state.phase === "evaluated"
          ? "Your installation was previously checked. Verify this session before coding."
          : "Ollama is available. Reuse an installed model without downloading anything.";
  panel.optional = runtime.installed.some(
    (id) => id === visionModel.digest || id === embeddingModel.digest,
  );
  panel.candidates = matches.map(({ route, verified, failed, sampled }) => ({
    digest: route.model.digest,
    name: route.model.name,
    reason:
      (route.warm ? "Already loaded" : "Fits estimated memory") +
      " · " +
      route.context +
      " tokens · " +
      Math.ceil(route.estimatedBytes / MiB) +
      " MiB estimated · " +
      (goal === "agent"
        ? fallback
          ? "Limited · Ask and Plan only"
          : verified
            ? "Previously passed · verify this session"
            : failed
              ? "Previous check failed · retry"
              : sampled
                ? "Structured tools passed a Windows sample · verify locally"
                : "Coding and tools require local verification"
        : goal === "suggest"
          ? "Inline suggestions require verification"
          : "Chat and planning require verification"),
  }));
  return panel;
}

export function redSample() {
  function chunk(type: string, data: Buffer) {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(128);
  header.writeUInt32BE(128, 4);
  header[8] = 8;
  header[9] = 2;
  const rgb = Buffer.alloc(385 * 128);
  for (let y = 0; y < 128; y++)
    for (let x = 0; x < 128; x++) rgb[385 * y + 1 + 3 * x] = 255;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rgb)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
