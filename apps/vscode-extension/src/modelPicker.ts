import * as vscode from "vscode";
import { sampleMemory } from "@kernivio/hardware-profiler";
import { arch } from "node:os";
import {
  rankLocal,
  registry,
  MiB,
  Ollama,
  type Route,
  type RoutePolicy,
} from "@kernivio/inference-core";
import { trusted } from "./context";
import type { Panel } from "./panel";

type Choice = vscode.QuickPickItem & {
  pin?: string;
  profile?: RoutePolicy["profile"];
};
export function modelPicker(
  context: vscode.ExtensionContext,
  changed: () => void,
) {
  const client = new Ollama();
  let snapshot: Panel["runtime"] = {
    status: "Checking",
    count: 0,
    selection: "Automatic",
    detail: "Checking local Ollama",
  };
  let seen: import("@kernivio/inference-core").Inventory | undefined;
  let pending: Promise<Route[]> | undefined;
  let picking = false;
  async function inspect() {
    if (!trusted()) return [];
    const memory = await sampleMemory();
    const resources =
      arch() +
      " · " +
      (memory.total / 1024 / MiB).toFixed(1) +
      " GiB RAM · " +
      Math.floor(memory.free / MiB) +
      " MiB available";
    const pin = context.globalState.get<string>("kernivio.pin");
    const profile = context.globalState.get<string>("kernivio.profile");
    const selection = pin
      ? (registry.find((m) => m.digest === pin)?.name ?? "Pinned model")
      : profile === "fast"
        ? "Fast"
        : profile === "advanced"
          ? "Advanced"
          : profile === "balanced"
            ? "Balanced"
            : "Automatic";
    try {
      const inventory = await client.inspect(AbortSignal.timeout(4000));
      if (!trusted()) return [];
      seen = inventory;
      const routes = rankLocal("chat", 1536, inventory, memory);
      const unavailable =
        (pin && !routes.some((r) => r.model.digest === pin)) ||
        (!pin &&
          profile === "advanced" &&
          !routes.some((r) => r.model !== registry[0]));
      snapshot = {
        status: "Connected",
        count: routes.length,
        selection,
        detail:
          (unavailable ? "Selection unavailable · " : "") +
          resources +
          " · " +
          routes.length +
          " compatible" +
          (routes[0] ? " · " + routes[0].pressure + " memory pressure" : ""),
      };
      return routes;
    } catch {
      snapshot = {
        status: "Offline",
        count: 0,
        selection,
        detail: "Start Ollama on this computer · " + resources,
      };
      return [];
    } finally {
      changed();
    }
  }
  function refresh() {
    return (pending ??= inspect().finally(() => {
      pending = undefined;
    }));
  }
  async function choose() {
    if (!trusted() || picking) return;
    picking = true;
    try {
      const routes = await refresh();
      const items: Choice[] = [
        {
          label: "Automatic",
          detail: "Adapt to the task, available memory and recent timings",
        },
      ];
      if (routes.length) {
        items.push(
          {
            label: "Fast",
            profile: "fast",
            detail: "Prefer the smallest eligible model",
          },
          {
            label: "Balanced",
            profile: "balanced",
            detail:
              "Weigh model size, latency and warm state equally across tasks",
          },
        );
        if (routes.some((r) => r.model !== registry[0]))
          items.push({
            label: "Advanced",
            profile: "advanced",
            detail: "Require a verified coding model of 1.5B or larger",
          });
        for (const r of routes)
          items.push({
            label: r.model.name,
            pin: r.model.digest,
            description: r.warm ? "Loaded" : "Installed",
            detail:
              "Pin this revision · " +
              Math.ceil(r.estimatedBytes / MiB) +
              " MiB estimated",
          });
      } else if (
        !context.globalState.get("kernivio.pin") &&
        !context.globalState.get("kernivio.profile")
      ) {
        void vscode.window.showInformationMessage(
          "No compatible local model available. Start Ollama and run Kernivio: Manage Models.",
        );
        return;
      }
      const pick = await vscode.window.showQuickPick(items, {
        title: "Kernivio · Select Model",
        placeHolder: "Applies to coding requests, including inline suggestions",
      });
      if (!pick || !trusted()) return;
      if (pick.pin || pick.profile) {
        const current = await refresh();
        if (
          !current.some((r) =>
            pick.pin
              ? r.model.digest === pick.pin
              : pick.profile !== "advanced" || r.model !== registry[0],
          )
        ) {
          void vscode.window.showWarningMessage(
            "Model availability changed. Select again.",
          );
          return;
        }
      }
      if (!trusted()) return;
      await context.globalState.update("kernivio.profile", pick.profile);
      await context.globalState.update("kernivio.pin", pick.pin);
      await refresh();
      return true;
    } finally {
      picking = false;
    }
  }
  return {
    refresh,
    inventory: () => seen,
    choose,
    read: (): Panel["runtime"] =>
      trusted()
        ? snapshot
        : {
            status: "Unavailable",
            selection: "Local only",
            count: 0,
            detail: "Open a trusted local window",
          },
  };
}
