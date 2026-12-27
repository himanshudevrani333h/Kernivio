import { freemem, totalmem } from "node:os";
import { deflateSync, crc32 } from "node:zlib";
import { modelTurn } from "@kernivio/agent-core";
import { z } from "zod";
import {
  registry,
  recommend,
  supported,
  inventoryOf,
  setupProgress,
  MiB,
  embeddingModel,
  visionModel,
  type Checks,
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
export function outcome(
  state: OnboardingState,
  policy: RoutePolicy,
  proof?: RoleProof,
): SetupPanel {
  const p = setupProgress(state);
  const panel = presentation(
    p,
    "error",
    "This check was interrupted. Check again to refresh local information.",
  );
  panel.operationId = state.operationId;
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
        " free RAM · " +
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
    panel.canInstall = supported && runtime.status === "unreachable";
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
  const matches = recommend(
    { ...state.hardware, ramBytes: totalmem(), freeBytes: freemem() },
    available,
    policy,
  ).filter((m) => m.installed);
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
    panel.agent = proof.agent;
    return panel;
  }
  if (state.phase === "evaluated" && !proof && state.proof.chat) {
    panel.steps[7]!.status = "action required";
  }
  if (!routes.length) {
    panel.message = !registry.some((m) => runtime.installed.includes(m.digest))
      ? "Ollama is running. No matching local coding model was found."
      : policy.pin || policy.profile === "advanced"
        ? "The preferred model is unavailable. Review your model preference or free some memory."
        : "There is too little free memory to load the installed coding model. Close unused applications and check again.";
    return panel;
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
  panel.candidates = routes.map((route) => ({
    digest: route.model.digest,
    name: route.model.name,
    reason:
      (route.warm ? "Already loaded" : "Fits estimated memory") +
      " · " +
      route.context +
      " tokens · " +
      Math.ceil(route.estimatedBytes / MiB) +
      " MiB estimated",
  }));
  return panel;
}

// The agent must choose a permitted read-only action and stop after the observation.
// These decisions are only parsed. There is no real workspace or tool dispatcher.
export const probeAgent: NonNullable<Checks["agent"]> = async (send) => {
  const task =
    "List the files once using the list tool, then report the filename.";
  const ask = async (step: number, plan = "", observation = "") => {
    const { prompt, format } = modelTurn({
      mode: "plan",
      task,
      step,
      plan,
      history: [],
      observation,
    });
    return JSON.parse(await send(prompt, format)) as unknown;
  };
  const { plan } = z
    .strictObject({ plan: z.string().trim().min(1).max(1024) })
    .parse(await ask(0));
  z.strictObject({ tool: z.literal("list"), root: z.literal(0) }).parse(
    await ask(1, plan),
  );
  const result = z
    .strictObject({ answer: z.string().max(1024) })
    .parse(await ask(2, plan, "hello.ts"));
  return result.answer.includes("hello.ts");
};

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
