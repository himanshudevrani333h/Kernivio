import { sampleMemory } from "./memory.js";
export * from "./memory.js";
import * as os from "node:os";
import { readFile, statfs } from "node:fs/promises";
import { inventory } from "./platform.js";
import { capability, type Capability } from "./schema.js";
export * from "./schema.js";
export function unifiedMemory(platform: string, architecture: string) {
  return platform === "darwin" && architecture === "arm64" ? true : null;
}
export async function profile(
  host: Capability["host"],
  signal: AbortSignal,
): Promise<Capability> {
  signal.throwIfAborted();
  const [devices, disk] = await Promise.all([
    inventory(signal).catch(() => ({ power: null, gpus: null })),
    Promise.resolve()
      .then(() => os.homedir())
      .then((home) => {
        if (home.startsWith("\\\\") || home.startsWith("//"))
          throw Error("Network home");
        return statfs(home);
      })
      .then((s) => s.bavail * s.bsize)
      .catch(() => null),
  ]);
  signal.throwIfAborted();
  const cpus = os.cpus();
  const { cpuInfo, translated, ...observed } = {
    cpuInfo: undefined,
    translated: undefined,
    ...devices,
  };
  const linux =
    process.platform === "linux"
      ? await Promise.all([
          readFile("/proc/cpuinfo", "utf8").catch(() => ""),
          readFile("/proc/meminfo", "utf8").catch(() => ""),
        ])
      : undefined;
  signal.throwIfAborted();
  const flags = linux?.[0]
    ?.match(/^(?:flags|Features)\s*:\s*(.+)$/m)?.[1]
    ?.split(/\s+/);
  const swap = linux?.[1]?.match(/^SwapFree:\s*(\d+)\s+kB/m)?.[1];
  const machine = os.machine();
  const arch: Record<string, string> = {
    x86_64: "x64",
    amd64: "x64",
    aarch64: "arm64",
    arm64: "arm64",
  };
  const native = arch[machine.toLowerCase()];
  const memory = await sampleMemory();
  signal.throwIfAborted();
  const details = {
    memory,
    sampledAt: Date.now(),
    release: os.release(),
    machine: machine || null,
    physicalCores: cpuInfo?.cores ?? null,
    vendor:
      cpuInfo?.vendor ??
      linux?.[0]?.match(/^vendor_id\s*:\s*(\S+)/m)?.[1] ??
      null,
    cpuUtilization: cpuInfo?.load ?? null,
    swapFreeBytes: swap ? Number(swap) * 1024 : null,
    emulated: translated ?? (native && native !== process.arch ? true : null),
    instructions: flags
      ? flags.filter((flag) =>
          [
            "sse4_2",
            "avx",
            "avx2",
            "avx512f",
            "fma",
            "asimd",
            "neon",
            "sve",
            "sve2",
          ].includes(flag),
        )
      : null,
  };
  return capability.parse({
    host,
    platform: os.platform(),
    architecture: os.arch(),
    cpu: cpus[0]?.model.trim() || null,
    threads: cpus.length || null,
    ramBytes: memory.total || null,
    freeBytes: memory.free,
    homeDiskFreeBytes:
      disk !== null && Number.isSafeInteger(disk) && disk >= 0 ? disk : null,
    unified: translated ? true : unifiedMemory(os.platform(), os.arch()),
    details,
    ...observed,
  });
}
