import type { Capability } from "@kernivio/hardware-profiler";
import {
  available,
  registry,
  agentSamples,
  requiredDisk,
  admissionBytes,
  type Inventory,
} from "./registry.js";
import { rankLocal, type RoutePolicy } from "./routing.js";

import type { RoleProof } from "./verification.js";
export type Goal = "agent" | "suggest" | "plan" | "custom";
export const catalogVersion = 3;
export function recommend(
  hardware: Capability,
  inventory: Inventory,
  policy: RoutePolicy = {},
  destinationFree?: number,
  goal: Goal = "custom",
  proofs: readonly RoleProof[] = [],
) {
  const { ramBytes, freeBytes, platform, architecture } = hardware;
  if (
    hardware.host !== "local" ||
    !["win32", "linux", "darwin"].includes(platform) ||
    !["x64", "arm64"].includes(architecture) ||
    (hardware.details?.emulated === true &&
      !(platform === "darwin" && architecture === "x64" && hardware.unified)) ||
    ramBytes === null ||
    freeBytes === null
  )
    return [];
  const possible = registry.filter((m) => {
    const entries = inventory.installed.filter((i) => i.name === m.name);
    if (entries.length) return entries.length === 1 && available(m, entries);
    return (
      freeBytes >= admissionBytes(m, m.context, false, true) &&
      (destinationFree === undefined ||
        (Number.isSafeInteger(destinationFree) &&
          destinationFree >= requiredDisk(m)))
    );
  });
  const routes = rankLocal(
    goal === "agent" ? "agent" : goal === "suggest" ? "completion" : "chat",
    goal === "agent" ? 1536 : 256,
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
          : route.model !== registry[0] && route.context === 2048
            ? "balanced"
            : "entry";
      const evidence = installed
        ? proofs.find(
            (p) =>
              p.digest === route.model.digest &&
              p.runtimeVersion === inventory.version,
          )
        : undefined;
      const verified =
        !!evidence?.chat && !!evidence.agent && !!evidence.evidence?.strategy;
      const failed =
        !!evidence && (!evidence.chat || (!!evidence.evidence && !verified));
      const sampled = agentSamples.some(
        (sample) =>
          sample.digest === route.model.digest &&
          sample.runtimeVersion === inventory.version &&
          sample.backend === route.model.backend &&
          route.context >= sample.context,
      );
      const reliability = verified
        ? evidence.evidence!.failures.length === 0
          ? 1
          : 0
        : 0;
      const suitability =
        goal === "agent"
          ? verified
            ? 5 + reliability
            : failed
              ? evidence?.evidence?.code
                ? 1
                : 0
              : sampled
                ? 4
                : installed
                  ? 3
                  : route.model === registry[2] && route.pressure === "low"
                    ? 2.5
                    : 2
          : 0;
      return {
        suitability,
        verified,
        sampled,
        failed,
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
    .sort(
      (a, b) =>
        b.suitability - a.suitability ||
        Number(b.installed) - Number(a.installed) ||
        (goal === "agent"
          ? b.route.score - a.route.score || a.downloadBytes - b.downloadBytes
          : 0),
    );
}
