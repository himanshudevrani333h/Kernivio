import type { Capability } from "@kernivio/hardware-profiler";
import {
  available,
  registry,
  requiredDisk,
  estimatedBytes,
  MiB,
  type Inventory,
} from "./registry.js";
import { rankLocal, type RoutePolicy } from "./routing.js";

export const catalogVersion = 1;
export function recommend(
  hardware: Capability,
  inventory: Inventory,
  policy: RoutePolicy = {},
  destinationFree?: number,
) {
  const { ramBytes, freeBytes, platform, architecture } = hardware;
  if (
    hardware.host !== "local" ||
    !["win32", "linux", "darwin"].includes(platform) ||
    !["x64", "arm64"].includes(architecture) ||
    hardware.details?.emulated === true ||
    ramBytes === null ||
    freeBytes === null
  )
    return [];
  const possible = registry.filter((m) => {
    const entries = inventory.installed.filter((i) => i.name === m.name);
    if (entries.length) return entries.length === 1 && available(m, entries);
    return (
      freeBytes >= estimatedBytes(m, m.context) + 384 * MiB &&
      (destinationFree === undefined ||
        (Number.isSafeInteger(destinationFree) &&
          destinationFree >= requiredDisk(m)))
    );
  });
  const routes = rankLocal(
    "chat",
    256,
    {
      ...inventory,
      installed: possible,
      running: inventory.running.filter((r) =>
        available(r, inventory.installed),
      ),
    },
    { total: ramBytes, free: freeBytes },
    { profile: "balanced", ...policy },
  );
  return routes
    .map((route) => {
      const installed = available(route.model, inventory.installed);
      const downloadBytes = installed ? 0 : route.model.bytes;
      const tier =
        route.pressure === "high"
          ? "limited"
          : route.model === registry[1] && route.context === 2048
            ? "balanced"
            : "entry";
      return {
        route,
        tier,
        installed,
        downloadBytes,
        storageChecked: installed || destinationFree !== undefined,
        confidence: route.latencyMs !== null ? "sampled" : "estimated",
        reason: route.warm
          ? "Already loaded"
          : installed
            ? "Reuse an exact installed revision"
            : "Fits conservative RAM estimate",
      };
    })
    .sort((a, b) => Number(b.installed) - Number(a.installed));
}
