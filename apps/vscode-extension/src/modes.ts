import { z } from "zod";
import type { RoleProof } from "@kernivio/inference-core";
export const mode = z.enum(["ask", "plan", "edit", "agent", "debug"]);
export type Mode = z.infer<typeof mode>;
export const readiness = z.strictObject({
  state: z.enum([
    "Available",
    "Requires configuration",
    "Requires compatible model",
    "Requires runtime",
    "Requires trusted workspace",
    "Temporarily unavailable",
    "Unsupported on this hardware",
    "Not implemented",
  ]),
  reason: z.string().max(256),
  code: z.string().max(40),
  action: z.enum([
    "configure",
    "trust",
    "folder",
    "retry",
    "reconnect",
    "hardware",
    "none",
  ]),
});
export const modeMap = z.record(mode, readiness);
export type Modes = z.infer<typeof modeMap>;
type Ready = z.infer<typeof readiness>;
export function outcomeReason(proof?: RoleProof) {
  const failure = proof?.evidence?.failures.at(-1);
  const stage = failure ? " (" + failure.stage + ")" : "";
  const messages = {
    unsupported:
      "The model does not report the required generation capability.",
    runtime:
      "Ollama failed during the local test. Check the service and retry.",
    memory:
      "Not enough free memory for the agent context. Close other applications and retry.",
    slow: "Inference is too slow for this test. Free resources and retry.",
    invalid:
      "The model returned an invalid action. Retry or verify another model.",
    timeout:
      "The capability check timed out. Retry when local inference is less busy.",
    configuration: "The model revision, quantization or context needs review.",
    untested:
      "This model has not passed the agent checks. Verify it or choose another model.",
  };
  return messages[failure?.reason ?? "untested"] + stage;
}
export function readinessFor(input: {
  trusted: boolean;
  remote: boolean;
  folder: boolean;
  offline: boolean;
  changed?: boolean;
  agentChanged?: boolean;
  memory?: boolean;
  unsupported?: boolean;
  proof?: RoleProof | undefined;
  agent?: RoleProof | undefined;
}): Modes {
  const { proof, agent } = input;
  const ready = (reason: string): Ready => ({
    state: "Available",
    reason,
    code: "ready",
    action: "none",
  });
  const block = (
    state: Ready["state"],
    code: string,
    reason: string,
    action: Ready["action"],
  ): Ready => ({ state, code, reason, action });
  const base = !input.trusted
    ? block(
        "Requires trusted workspace",
        "trust",
        "Trust this workspace before using local coding tools.",
        "trust",
      )
    : input.remote
      ? block(
          "Requires configuration",
          "remote",
          "Open a local desktop window.",
          "folder",
        )
      : input.offline
        ? block(
            "Requires runtime",
            "offline",
            "Local Ollama is disconnected. Start it and reconnect.",
            "reconnect",
          )
        : input.changed
          ? block(
              "Requires compatible model",
              "changed",
              "The runtime or verified model changed. Check the installed revision again.",
              "configure",
            )
          : !proof?.chat
            ? block(
                "Requires configuration",
                "setup",
                "Verify local chat before using coding modes.",
                "configure",
              )
            : undefined;
  const root = !input.folder
    ? block(
        "Requires configuration",
        "workspace",
        "Open a trusted local folder for workspace tools.",
        "folder",
      )
    : undefined;
  const failed = agent?.evidence?.failures.at(-1)?.reason ?? "untested";
  const hasTools = !!agent?.agent && !!agent.evidence?.strategy;
  const temporary = [
    "timeout",
    "runtime",
    "slow",
    "memory",
    "invalid",
  ].includes(failed);
  const missing = input.agentChanged
    ? block(
        "Requires compatible model",
        "changed",
        "Agent revision is missing or changed. Verify another local model.",
        "configure",
      )
    : input.unsupported
      ? block(
          "Unsupported on this hardware",
          "hardware",
          "Use a supported local desktop architecture.",
          "hardware",
        )
      : input.memory
        ? block(
            "Temporarily unavailable",
            "memory",
            "Insufficient memory for the verified agent. Close other applications and check again.",
            "hardware",
          )
        : hasTools
          ? undefined
          : block(
              temporary
                ? "Temporarily unavailable"
                : "Requires compatible model",
              failed,
              outcomeReason(agent),
              failed === "memory"
                ? "hardware"
                : temporary
                  ? "retry"
                  : "configure",
            );
  const agentBlock = base ?? root ?? missing;
  return {
    ask: base ?? ready("Chat using the verified local model."),
    plan:
      base ??
      ready(
        "Prepare a plan in this conversation. No workspace tools or file changes.",
      ),
    edit:
      base ??
      root ??
      (!missing
        ? ready("Reviewed workspace edits. No processes.")
        : proof?.evidence?.code
          ? ready(
              "Selection only. Review a proposed replacement in a diff and use editor Undo to revert.",
            )
          : missing),
    agent: agentBlock ?? ready("Workspace tools and changes with approval."),
    debug:
      agentBlock ?? ready("Diagnostics and reviewed tests. No file changes."),
  };
}

export function implementationRequest(question: string, answer: string) {
  const plan = answer.replace(/^\*\*Proposed plan\*\*\s*/, "").trim();
  if (
    !plan ||
    new TextEncoder().encode(plan).length > 1024 ||
    new TextEncoder().encode(question).length > 512 ||
    new TextEncoder().encode(question + plan).length > 1400
  )
    throw Error("Edit the plan to fit the local task budget.");
  return { task: question, plan };
}
