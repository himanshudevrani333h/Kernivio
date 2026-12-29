import { z } from "zod";
import { MemoryPressureError } from "./registry.js";

export const modelFacts = z.strictObject({
  tools: z.boolean(),
  completion: z.boolean(),
  insert: z.boolean(),
  context: z.number().int().positive().nullable(),
  quantization: z.enum(["matched", "unknown", "mismatch"]),
});
export type ModelFacts = z.infer<typeof modelFacts>;
export function reportedFacts(raw: unknown, quantization: string): ModelFacts {
  const meta = z
    .object({
      capabilities: z.array(z.string().max(64)).max(64),
      details: z
        .object({ quantization_level: z.string().optional() })
        .optional(),
      model_info: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(raw);
  const info = meta.model_info;
  const family = info?.["general.architecture"];
  const ctx =
    typeof family === "string" ? info?.[family + ".context_length"] : null;
  const q = meta.details?.quantization_level;
  return modelFacts.parse({
    tools: meta.capabilities.includes("tools"),
    completion: meta.capabilities.includes("completion"),
    insert: meta.capabilities.includes("insert"),
    context: ctx ?? null,
    quantization: !q ? "unknown" : q === quantization ? "matched" : "mismatch",
  });
}

export const strategy = z.enum(["native", "structured"]);
export const problem = z.enum([
  "unsupported",
  "runtime",
  "memory",
  "slow",
  "invalid",
  "timeout",
  "configuration",
  "untested",
]);
export type AgentProblem = z.infer<typeof problem>;
export const failure = z.strictObject({
  stage: z.enum([
    "metadata",
    "code",
    "plan",
    "list",
    "read",
    "patch",
    "test",
    "result",
    "agent",
  ]),
  reason: problem,
  strategy: strategy.optional(),
  attempt: z.number().int().min(1).max(2),
});
export type Failure = z.infer<typeof failure>;
export const agentEvidence = z.strictObject({
  strategy: strategy.nullable(),
  code: z.boolean(),
  facts: modelFacts.optional(),
  failures: z.array(failure).max(8),
  elapsedMs: z.number().int().nonnegative(),
});
export class InvalidDecision extends Error {}
export function failureReason(error: unknown): AgentProblem {
  if (error instanceof MemoryPressureError) return "memory";
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (
    error instanceof SyntaxError ||
    error instanceof InvalidDecision ||
    error instanceof z.ZodError
  )
    return "invalid";
  if (
    error instanceof Error &&
    /context budget|revision|digest/.test(error.message)
  )
    return "configuration";
  return "runtime";
}
export type ToolFeedback = { call: string; result: string };
export type SendDecision = (
  text: string,
  format: Record<string, unknown>,
  feedback?: ToolFeedback,
) => Promise<string>;
export type Probe = (
  send: SendDecision,
  step: (name: Failure["stage"]) => void,
) => Promise<boolean>;

const fields = z.object({
  properties: z.record(z.string(), z.unknown()),
  required: z.array(z.string()),
});
const names = new Set([
  "list",
  "read",
  "search",
  "symbols",
  "diagnostics",
  "gitStatus",
  "gitDiff",
  "create",
  "patch",
  "rename",
  "delete",
  "test",
  "terminal",
  "finish",
  "plan",
]);
export function nativeTools(format: Record<string, unknown>) {
  const options = Array.isArray(format.anyOf) ? format.anyOf : [format];
  return options.map((item) => {
    const { properties, required } = fields.parse(item);
    const { tool, ...args } = properties;
    delete args.root;
    const name = tool
      ? z.object({ const: z.string() }).parse(tool).const
      : "answer" in properties
        ? "finish"
        : "plan";
    if (!names.has(name)) throw new InvalidDecision();
    return {
      type: "function",
      function: {
        name,
        description:
          name === "finish"
            ? "Report the result once the task is complete."
            : name,
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: args,
          required: required.filter((k) => k !== "tool" && k !== "root"),
        },
      },
    };
  });
}
export function nativeReply(
  raw: unknown,
  allowed: ReturnType<typeof nativeTools>,
) {
  const data = z
    .object({
      done: z.literal(true),
      done_reason: z.string().optional(),
      message: z.object({
        role: z.literal("assistant"),
        tool_calls: z
          .array(
            z.object({
              function: z.object({
                name: z.string(),
                arguments: z.record(z.string(), z.unknown()),
              }),
            }),
          )
          .length(1),
      }),
    })
    .parse(raw);
  const { name, arguments: args } = data.message.tool_calls[0]!.function;
  const contract = allowed.find((t) => t.function.name === name)?.function
    .parameters;
  if (
    !contract ||
    data.done_reason === "length" ||
    Object.keys(args).some((k) => !Object.hasOwn(contract.properties, k)) ||
    contract.required.some((k) => !Object.hasOwn(args, k))
  )
    throw new InvalidDecision();
  return JSON.stringify(
    name === "finish" || name === "plan"
      ? args
      : { ...args, tool: name, root: 0 },
  );
}
export function nativeMessages(prompt: string, feedback?: ToolFeedback) {
  if (!feedback) return [{ role: "user", content: prompt }];
  const { tool, ...values } = z
    .looseObject({ tool: z.string(), root: z.literal(0) })
    .parse(JSON.parse(feedback.call));
  const args: Record<string, unknown> = { ...values };
  delete args.root;
  if (!names.has(tool)) throw new InvalidDecision();
  return [
    { role: "user", content: prompt },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ function: { name: tool, arguments: args } }],
    },
    { role: "tool", tool_name: tool, content: feedback.result },
  ];
}
