import * as vscode from "vscode";
import {
  LocalRouter,
  Ollama,
  MiB,
  type RoutePolicy,
} from "@kernivio/inference-core";
import { trusted } from "./context";

const routers = new WeakMap<vscode.ExtensionContext, LocalRouter>();
export function routing(context: vscode.ExtensionContext) {
  const previous = routers.get(context);
  if (previous) return previous;
  const router = new LocalRouter(new Ollama(), () => {
    if (!trusted()) throw Error("Local trust required");
    return {
      profile:
        context.globalState.get<RoutePolicy["profile"]>("kernivio.profile"),
      pin: context.globalState.get<string>("kernivio.pin"),
      timings: context.globalState.get<Record<string, number>>(
        "kernivio.timings",
        {},
      ),
    };
  });
  routers.set(context, router);
  context.subscriptions.push(
    vscode.commands.registerCommand("kernivio.routing", () => {
      if (!trusted()) return;
      const route = router.last;
      const { active, waiting } = router.queue.state;
      const info = route
        ? [
            route.task,
            route.model.name,
            route.pinned ? "pinned" : "automatic",
            route.warm ? "warm" : "cold",
            route.pressure + " pressure",
            route.context + " tokens",
            Math.ceil(route.estimatedBytes / MiB) + " MiB estimated",
            route.latencyMs === null
              ? "no timing"
              : Math.round(route.latencyMs) + " ms sampled",
            route.recovery ? "memory retry" : "first attempt",
          ].join(" · ")
        : (router.unavailable ?? "No coding model selected yet");
      void vscode.window.showInformationMessage(
        info + " · " + Number(active) + " active · " + waiting + " waiting",
      );
      return route ?? { reason: info };
    }),
  );
  return router;
}
