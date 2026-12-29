import { z } from "zod";
export * from "./tools.js";
export * from "./loop.js";
export * from "./probe.js";
export * from "./mcp.js";
export * from "./sdk.js";

const mode = z.enum(["ask", "plan", "edit", "agent", "debug"]);
export type Mode = z.infer<typeof mode>;
export interface HostScope {
  // Replace when the workspace, trust, mode or run changes.
  readonly session: symbol;
  readonly mode: Mode;
  readonly trusted: boolean;
  readonly local: boolean;
  readonly roots: readonly number[];
}

const root = z.number().int().nonnegative();
const label = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value),
  );
const path = label.refine((value) => {
  const parts = value.split("/");
  return (
    parts.length <= 32 &&
    parts.every(
      (part) =>
        part.length > 0 &&
        !part.startsWith(".") &&
        !/[\\:*?"<>|]|[. ]$/u.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
    )
  );
});
const file = { root, path };
const observation = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("list"), root, path: path.optional() }),
  z.strictObject({ tool: z.literal("read"), ...file }),
  z.strictObject({ tool: z.literal("search"), root, query: label }),
  z.strictObject({ tool: z.literal("symbols"), root, query: label }),
  z.strictObject({ tool: z.literal("diagnostics"), ...file }),
  z.strictObject({ tool: z.literal("gitStatus"), root }),
  z.strictObject({
    tool: z.literal("gitDiff"),
    root,
    path: path.refine((value) => !value.startsWith("-")).optional(),
  }),
]);
export type Observation = Readonly<z.infer<typeof observation>>;

const content = z
  .string()
  .max(16384)
  .refine((s) => !s.includes("\0"));
const mutation = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("create"), ...file, content }),
  z.strictObject({
    tool: z.literal("patch"),
    ...file,
    original: content.refine((s) => s.length > 0),
    replacement: content,
  }),
  z.strictObject({ tool: z.literal("rename"), ...file, destination: path }),
  z.strictObject({ tool: z.literal("delete"), ...file }),
]);
const processRequest = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("test"), root, task: label }),
  z.strictObject({
    tool: z.literal("terminal"),
    root,
    executable: label,
    args: z.array(label).max(32),
  }),
]);

const request = z.discriminatedUnion("tool", [
  observation,
  mutation,
  processRequest,
]);
export function validAction(input: unknown) {
  const parsed = request.safeParse(input);
  return parsed.success && parsed.data.root === 0;
}
export type Mutation = z.infer<typeof mutation>;
export type Command = z.infer<typeof processRequest>;
export type Effect = Mutation | Command;
type Blocked =
  | { status: "denied"; reason: "invalid" | "scope" | "mode" }
  | {
      status: "approval-required";
      tool: z.infer<typeof mutation | typeof processRequest>["tool"];
    };

function authorize(
  raw: string,
  scope: HostScope,
):
  | Extract<Blocked, { status: "denied" }>
  | { status: "approval-required"; call: Effect }
  | Observation {
  if (
    typeof scope.session !== "symbol" ||
    !Array.isArray(scope.roots) ||
    scope.trusted !== true ||
    scope.local !== true ||
    !mode.safeParse(scope.mode).success
  )
    return { status: "denied", reason: "scope" };
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 65536)
    return { status: "denied", reason: "invalid" };
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { status: "denied", reason: "invalid" };
  }
  const parsed = request.safeParse(input);
  if (!parsed.success) return { status: "denied", reason: "invalid" };
  const call = parsed.data;
  if (!scope.roots.includes(call.root))
    return { status: "denied", reason: "scope" };
  switch (call.tool) {
    case "list":
    case "read":
    case "search":
    case "symbols":
    case "diagnostics":
    case "gitStatus":
    case "gitDiff":
      return Object.freeze(call);
    case "create":
    case "patch":
    case "rename":
    case "delete":
      if (scope.mode === "edit" || scope.mode === "agent")
        return { status: "approval-required", call };
      break;
    case "test":
    case "terminal":
      if (scope.mode === "agent" || scope.mode === "debug")
        return { status: "approval-required", call };
      break;
  }
  return { status: "denied", reason: "mode" };
}

// Only a host-installed review handler may process an effect.
export function createDispatcher<T>(
  currentScope: () => HostScope,
  observe: (call: Observation, signal: AbortSignal) => Promise<T>,
  review?: (call: Effect, signal: AbortSignal, guard: () => void) => Promise<T>,
) {
  return async (
    raw: string,
    signal: AbortSignal,
  ): Promise<
    Blocked | { status: "failed" } | { status: "observed"; value: T }
  > => {
    signal.throwIfAborted();
    const scope = currentScope();
    const { session, mode: selected } = scope;
    const decision = authorize(raw, scope);
    if ("status" in decision && decision.status === "denied") return decision;
    if ("status" in decision && !review)
      return { status: "approval-required", tool: decision.call.tool };
    const call = "status" in decision ? decision.call : decision;
    const valid = () => {
      const latest = currentScope();
      return (
        latest.session === session &&
        latest.mode === selected &&
        latest.local === true &&
        latest.trusted === true &&
        Array.isArray(latest.roots) &&
        latest.roots.includes(call.root)
      );
    };
    const guard = () => {
      signal.throwIfAborted();
      if (!valid()) throw Error("Scope expired");
    };
    signal.throwIfAborted();
    let value: T;
    try {
      guard();
      value =
        "status" in decision
          ? await review!(decision.call, signal, guard)
          : await observe(decision, signal);
    } catch {
      signal.throwIfAborted();
      return { status: "failed" };
    }
    signal.throwIfAborted();
    if (!valid()) return { status: "denied", reason: "scope" };
    return { status: "observed", value };
  };
}
