import type { Capability } from "@kernivio/hardware-profiler";
export const MiB = 1024 ** 2;
export const visionModel = Object.freeze({
  quantization: "Q4_0",
  name: "moondream:latest",
  digest: "55fc3abd386771e5b5d1bbcc732f3c3f4df6e9f9f08f1131f9cc27ba2d1eec5b",
  source: "https://registry.ollama.ai/v2/library/moondream/manifests/latest",
  license: "Apache-2.0",
  bytes: 1738451197,
  context: 2048,
  backend: "ollama",
  vision: true,
});
export const embeddingModel = Object.freeze({
  name: "all-minilm:22m",
  digest: "1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef",
  source: "https://registry.ollama.ai/v2/library/all-minilm/manifests/22m",
  backend: "ollama",
  license: "Apache-2.0",
  quantization: "F16",
  context: 256,
  dimensions: 384,
  bytes: 45960996,
});
export const capabilities = {
  streaming: true,
  cancellation: true,
  lifecycle: true,
  health: true,
  chat: true,
  fim: true,
  tools: false,
  vision: false,
  embeddings: false,
  structured: false,
} as const;
function entry(tag: string, digest: string, bytes: number, kvPerToken: number) {
  return Object.freeze({
    name: "qwen2.5-coder:" + tag,
    digest,
    bytes,
    kvPerToken,
    source:
      "https://registry.ollama.ai/v2/library/qwen2.5-coder/manifests/" + tag,
    license: "Apache-2.0",
    quantization: "Q4_K_M",
    backend: "ollama",
    context: 2048,
    capabilities,
    quality: null,
    speed: null,
  });
}
export const registry = Object.freeze([
  entry(
    "0.5b",
    "4ff64a7f502a08b7616edb8ca0a79eb1853fc363d842b7df4b46915d11a3fb09",
    397821516,
    12288,
  ),
  entry(
    "1.5b",
    "d7372fd828518a4d38b1eb196c673c31a85f2ed302b3d1e406c4c2d1b64a0668",
    986062089,
    28672,
  ),
  entry(
    "7b",
    "dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364",
    4683087561,
    57344,
  ),
]);
// Observations from the local synthetic suite, never runtime authority.
// A changed digest or runtime must not inherit these observations.
export const agentSamples = [
  {
    digest: "d7372fd828518a4d38b1eb196c673c31a85f2ed302b3d1e406c4c2d1b64a0668",
    runtimeVersion: "0.40.25",
    backend: "ollama",
    platform: "win32",
    architecture: "x64",
    context: 2048,
    strategy: "structured",
    elapsedMs: 145075,
  },
] as const;
export type Model = (typeof registry)[number];
export type Local = { name: string; digest: string };
export type Inventory = {
  version: string;
  installed: Local[];
  running: Local[];
};
export class InferenceError extends Error {}
export class MemoryPressureError extends InferenceError {}
export function estimatedBytes(model: Model, context: number) {
  if (!Number.isSafeInteger(context) || context <= 0 || context > model.context)
    throw new RangeError("Invalid model context");
  return model.bytes + model.kvPerToken * context + 384 * MiB;
}
export function admissionBytes(
  model: Model,
  context: number,
  warm: boolean,
  download = false,
) {
  const estimate = estimatedBytes(model, context);
  return (
    (warm ? 64 * MiB + model.kvPerToken * context : estimate) +
    (download ? 384 : 256) * MiB
  );
}
export function requiredDisk(model: Model) {
  return model.bytes + 256 * MiB;
}
export function available(model: Local, items: Local[]) {
  return items.some((i) => i.name === model.name && i.digest === model.digest);
}
export function routes(
  h: Capability,
  state: Inventory,
  timings: Readonly<Record<string, number>> = {},
) {
  if (h.host !== "local")
    throw new InferenceError(
      "A remote extension host cannot inspect the local runtime.",
    );
  return registry
    .map((model) => {
      const installed = available(model, state.installed);
      const warm = installed && available(model, state.running);
      const prior = state.installed.find((i) => i.name === model.name);
      const conflict = !installed && prior !== undefined;
      const replaceDigest =
        conflict && /^[a-f0-9]{64}$/.test(prior.digest)
          ? prior.digest
          : undefined;
      const estimate = estimatedBytes(model, model.context);
      const free = h.freeBytes;
      const required = admissionBytes(model, model.context, warm, !installed);
      const gpu =
        !h.unified &&
        h.gpus?.some(
          (g) =>
            g.backendHint &&
            g.dedicatedBytes !== null &&
            g.dedicatedBytes >= estimate + 512 * MiB,
        );
      const reason =
        conflict && !replaceDigest
          ? "Remote or unrecognized model; replacement blocked."
          : free === null ||
              !Number.isSafeInteger(free) ||
              free < 0 ||
              h.ramBytes === null ||
              free > h.ramBytes
            ? "Free memory unknown."
            : free < required
              ? "Insufficient free memory."
              : !installed &&
                  (h.homeDiskFreeBytes === null ||
                    h.homeDiskFreeBytes < requiredDisk(model))
                ? "Insufficient or unknown disk space."
                : null;
      const measured = timings[model.digest];
      const latency =
        measured !== undefined && Number.isFinite(measured) && measured > 0
          ? measured
          : null;
      return {
        replaceDigest,
        latency,
        model,
        installed,
        warm,
        estimate,
        required,
        reason,
        explanation: warm
          ? "Already loaded"
          : installed
            ? "Reuse verified local model"
            : gpu
              ? "GPU candidate; driver support not guaranteed"
              : "Fits estimated RAM budget",
      };
    })
    .sort(
      (a, b) =>
        Number(!!a.reason) - Number(!!b.reason) ||
        Number(b.warm) - Number(a.warm) ||
        Number(b.installed) - Number(a.installed) ||
        (a.latency !== null && b.latency !== null
          ? a.latency - b.latency
          : 0) ||
        ((h.freeBytes ?? 0) < 3 * 1024 * MiB
          ? a.estimate - b.estimate
          : b.estimate - a.estimate),
    );
}
