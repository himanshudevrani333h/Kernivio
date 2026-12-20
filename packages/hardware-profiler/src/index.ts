import * as os from "node:os";
import { statfs } from "node:fs/promises";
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
  return capability.parse({
    host,
    platform: os.platform(),
    architecture: os.arch(),
    cpu: cpus[0]?.model.trim() || null,
    threads: cpus.length || null,
    ramBytes: os.totalmem() || null,
    freeBytes: os.freemem(),
    homeDiskFreeBytes:
      disk !== null && Number.isSafeInteger(disk) && disk >= 0 ? disk : null,
    unified: unifiedMemory(os.platform(), os.arch()),
    ...devices,
  });
}
