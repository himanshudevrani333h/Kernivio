import assert from "node:assert/strict";
import {
  runExtensionAgent,
  type AgentExtension,
  type ProviderExtension,
  type ToolExtension,
} from "../packages/agent-core/dist/index.js";

// A deterministic local provider makes this example runnable without a model.
const provider: ProviderExtension = {
  async complete(prompt, signal) {
    signal.throwIfAborted();
    return JSON.stringify({
      answer: prompt.includes("guide.md")
        ? "The guide is present."
        : "Guide missing.",
    });
  },
};
const tool: ToolExtension = {
  tool: "list",
  async observe(call, signal) {
    signal.throwIfAborted();
    assert.deepEqual(call, { tool: "list", root: 0 });
    return "guide.md";
  },
};
const agent: AgentExtension = {
  async decide(turn, local, signal) {
    if (!turn.step)
      return JSON.stringify({ plan: "Check the synthetic file list." });
    if (turn.step === 1) return JSON.stringify({ tool: "list", root: 0 });
    return local.complete(turn.observation, signal);
  },
};
const session = Symbol();
const activity: string[] = [];
const result = await runExtensionAgent(
  {
    provider,
    agent,
    tools: [tool],
    scope: () => ({
      session,
      mode: "ask",
      trusted: true,
      local: true,
      roots: [0],
    }),
  },
  {
    task: "Is there a guide?",
    signal: AbortSignal.timeout(5000),
    activity: (message) => activity.push(message),
  },
);
assert.equal(result.reason, "finished");
assert.equal(result.steps, 1);
assert.ok(activity.some((m) => m.includes("The guide is present.")));
console.log("Provider, observation tool and agent example passed.");
