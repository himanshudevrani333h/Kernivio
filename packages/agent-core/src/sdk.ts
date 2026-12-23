import { createDispatcher, type HostScope, type Observation } from "./index.js";
import { runAgent, type RunOptions, type Turn } from "./loop.js";
import { bounded } from "./process.js";

// Trusted, statically composed extensions. No module loading from workspace data.
export interface ProviderExtension {
  complete(prompt: string, signal: AbortSignal): Promise<string>;
}
export interface ToolExtension {
  tool: Observation["tool"];
  observe(call: Observation, signal: AbortSignal): Promise<string>;
}
export interface AgentExtension {
  decide(
    turn: Turn,
    provider: ProviderExtension,
    signal: AbortSignal,
  ): Promise<string>;
}
export interface ExtensionHost {
  scope: () => HostScope;
  provider: ProviderExtension;
  tools: readonly ToolExtension[];
  agent: AgentExtension;
}
export function runExtensionAgent(
  host: ExtensionHost,
  options: Pick<RunOptions, "task" | "signal" | "activity">,
) {
  const { mode, session, roots } = structuredScope(host.scope());
  const tools = new Map(host.tools.map((tool) => [tool.tool, tool]));
  if (tools.size !== host.tools.length) throw Error("Duplicate tool");
  function guard(signal: AbortSignal) {
    signal.throwIfAborted();
    const current = structuredScope(host.scope());
    if (
      current.session !== session ||
      current.mode !== mode ||
      current.roots.length !== roots.length ||
      roots.some((n, i) => n !== current.roots[i])
    )
      throw Error("Scope changed");
    return current;
  }
  const dispatch = createDispatcher(
    () => guard(options.signal),
    async (call, signal) => {
      const implementation = tools.get(call.tool);
      if (!implementation) throw Error("Tool unavailable");
      const text = await implementation.observe(call, signal);
      return { tool: call.tool, text: bounded(text) };
    },
  );
  return runAgent({
    ...options,
    mode,
    decide: async (turn, signal) => {
      guard(signal);
      const value = await host.agent.decide(turn, host.provider, signal);
      guard(signal);
      return value;
    },
    invoke: async (raw, signal) => {
      const result = await dispatch(raw, signal);
      if (result.status === "observed")
        return { ...result.value, status: "observed" };
      return {
        tool: "request",
        status: "denied",
        text: "Unavailable or denied",
      };
    },
  });
}
function structuredScope(scope: HostScope) {
  if (
    scope.trusted !== true ||
    scope.local !== true ||
    typeof scope.session !== "symbol" ||
    !Array.isArray(scope.roots) ||
    scope.roots.some((r) => !Number.isSafeInteger(r) || r < 0) ||
    !scope.roots.length ||
    !["ask", "plan", "edit", "agent", "debug"].includes(scope.mode)
  )
    throw Error("Local trusted scope required");
  return { ...scope, roots: [...scope.roots] };
}
