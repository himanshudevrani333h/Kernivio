import { z } from "zod";
const bytes = z.number().int().nonnegative().nullable();
const label = z.string().trim().min(1).max(256);
export const adapter = z.strictObject({
  name: label,
  driver: label.nullable(),
  dedicatedBytes: bytes,
  sharedBytes: bytes,
  backendHint: z.enum(["Metal", "NVIDIA driver"]).nullable(),
});
export type Adapter = z.infer<typeof adapter>;
export const details = z.strictObject({
  memory: z
    .strictObject({
      reported: bytes,
      total: bytes,
      free: bytes,
      source: label,
      pressure: label,
      reclaimable: bytes,
      swapUsed: bytes,
      sampledAt: z.number().int().nonnegative(),
    })
    .optional(),
  sampledAt: z.number().int().nonnegative(),
  release: label,
  machine: label.nullable(),
  physicalCores: z.number().int().positive().nullable(),
  vendor: label.nullable(),
  instructions: z.array(label).max(64).nullable(),
  swapFreeBytes: bytes,
  cpuUtilization: z.number().min(0).max(100).nullable(),
  emulated: z.boolean().nullable(),
});
export const capability = z
  .strictObject({
    host: z.enum(["local", "remote"]),
    details: details.optional(),
    platform: label,
    architecture: label,
    cpu: label.nullable(),
    threads: z.number().int().positive().nullable(),
    ramBytes: bytes,
    freeBytes: bytes,
    homeDiskFreeBytes: bytes,
    power: z.enum(["AC", "battery"]).nullable(),
    unified: z.boolean().nullable(),
    gpus: z.array(adapter).nullable(),
  })
  .refine(
    (p) =>
      p.freeBytes === null || p.ramBytes === null || p.freeBytes <= p.ramBytes,
  )
  .refine((p) => !p.unified || !p.gpus?.some((g) => g.dedicatedBytes !== null));
export type Capability = z.infer<typeof capability>;
export interface BenchmarkPort {
  run(
    input: {
      hardware: Capability;
      modelRevision: string;
      quantization: string;
      contextTokens: number;
      backend: string;
    },
    signal: AbortSignal,
  ): Promise<{
    ttftMs: number;
    prefillTokensPerSecond: number;
    generationTokensPerSecond: number;
    loadMs: number;
    peakRamBytes: number | null;
    peakVramBytes: number | null;
  }>;
}
export function diagnostics(p: Capability): string[] {
  const gib = (value: number | null) =>
    value === null ? "unknown" : (value / 2 ** 30).toFixed(2) + " GiB";
  const freeRatio =
    p.freeBytes !== null && p.ramBytes ? p.freeBytes / p.ramBytes : null;
  return [
    p.host === "remote"
      ? "Remote extension host only. Local runtime hardware unknown."
      : "Local extension host",
    p.platform + " / " + p.architecture,
    ...(p.details
      ? [
          "OS release " +
            p.details.release +
            " · machine " +
            (p.details.machine ?? "unknown"),
          (p.details.physicalCores ?? "Unknown") +
            " physical cores · " +
            (p.details.vendor ?? "unknown vendor"),
          "CPU use " +
            (p.details.cpuUtilization === null
              ? "unknown"
              : p.details.cpuUtilization + "%") +
            " · swap free " +
            gib(p.details.swapFreeBytes),
          "Instruction sets · " +
            (p.details.instructions?.join(", ") || "unknown"),
          "Emulated · " +
            (p.details.emulated === null
              ? "unknown"
              : p.details.emulated
                ? "yes"
                : "no"),
        ]
      : []),
    (p.cpu ?? "Unknown CPU") +
      " / " +
      (p.threads ?? "unknown") +
      " logical CPUs",
    "RAM: " +
      gib(p.freeBytes) +
      " available of " +
      gib(p.ramBytes) +
      (p.unified ? " (unified; includes GPU memory)" : ""),
    ...(p.details?.memory
      ? [
          "Memory source: " +
            p.details.memory.source +
            " | OS pressure: " +
            p.details.memory.pressure +
            " | reported: " +
            gib(p.details.memory.reported) +
            " | reclaimable estimate: " +
            gib(p.details.memory.reclaimable),
        ]
      : []),
    "Memory pressure (free RAM estimate): " +
      (freeRatio === null
        ? "unknown"
        : freeRatio < 0.1
          ? "high"
          : freeRatio < 0.2
            ? "elevated"
            : "low"),
    "Home volume free: " + gib(p.homeDiskFreeBytes),
    "Power: " + (p.power ?? "unknown"),
    ...(p.gpus === null
      ? ["GPU inventory unavailable: unsupported or probe failed."]
      : p.gpus.length === 0
        ? ["No GPU reported."]
        : p.gpus.map(
            (g) =>
              g.name +
              " | " +
              (p.unified
                ? "unified RAM"
                : "VRAM " +
                  gib(g.dedicatedBytes) +
                  ", shared " +
                  gib(g.sharedBytes)) +
              " | driver " +
              (g.driver ?? "unknown") +
              " | backend hint: " +
              (g.backendHint ?? "unknown"),
          )),
    "CPU fallback candidate. Acceleration and model performance not verified.",
    "Unknown values were not reported reliably by this host.",
  ];
}
