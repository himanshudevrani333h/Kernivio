import { z } from "zod";
import { createHash } from "node:crypto";
import { validAction, type Mode } from "./index.js";
import type { Outcome } from "./tools.js";
import { bounded } from "./process.js";

const plan = z.strictObject({ plan: z.string().trim().min(1).max(1024) });
const finish = z.strictObject({ answer: z.string().trim().min(1).max(4096) });
export interface Turn {
  mode: Mode;
  task: string;
  plan: string;
  step: number;
  history: readonly string[];
  observation: string;
  repair?: boolean;
  feedback?: { call: string; result: string };
  sequential?: boolean;
  retryInvalid?: boolean;
  newProject?: boolean;
  fromApprovedPlan?: boolean;
  createdSource?: { path: string; body: string };
  createdTest?: string;
}
export type Decide = (turn: Turn, signal: AbortSignal) => Promise<string>;
export type Invoke = (raw: string, signal: AbortSignal) => Promise<Outcome>;
// A late model response must not resume a cancelled run.
async function decideUntil(pending: Promise<string>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([pending, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
function clip(value: string, bytes: number) {
  let out = "";
  for (const char of value) {
    if (Buffer.byteLength(out + char) > bytes) break;
    out += char;
  }
  return out;
}
export function responseSchema(edit: boolean, run: boolean) {
  const string = { type: "string" };
  const action = (tool: string, fields: Record<string, object> = {}) => ({
    type: "object",
    additionalProperties: false,
    properties: { tool: { const: tool }, root: { const: 0 }, ...fields },
    required: ["tool", "root", ...Object.keys(fields)],
  });
  const path = string;
  return {
    anyOf: [
      ...(edit
        ? [
            action("create", { path, content: string }),
            action("patch", { path, original: string, replacement: string }),
            action("rename", { path, destination: string }),
            action("delete", { path }),
          ]
        : []),
      ...(run
        ? [
            action("test", { task: string }),
            action("terminal", {
              executable: { const: "node" },
              args: { type: "array", items: string },
            }),
          ]
        : []),
      action("read", { path }),
      action("list"),
      action("search", { query: string }),
      action("symbols", { query: string }),
      action("diagnostics", { path }),
      action("gitStatus"),
      action("gitDiff"),
      {
        type: "object",
        properties: { answer: string },
        required: ["answer"],
        additionalProperties: false,
      },
    ],
  };
}
// Small contexts benefit from one concrete, feasible step at a time. Hints
// only narrow the tool menu. Paths and contents still come from the model,
// and each request must pass the dispatcher and the host review.
function nextProjectStep(turn: Turn) {
  if (!turn.sequential || turn.mode !== "agent" || turn.repair) return;
  const step = (
    tool: string,
    instruction: string,
    data = "",
    constraints: Record<string, object> = {},
  ) => {
    const choices = responseSchema(true, true).anyOf;
    // Keep the current instruction last. Replaying the implementation request
    // after a successful write can lead small models to recreate that file.
    const prefix = turn.createdSource
      ? ""
      : turn.newProject && tool === "create" && !turn.fromApprovedPlan
        ? "Implementation request: " + turn.task + "\n"
        : "Request: " + turn.task + "\nPlan: " + clip(turn.plan, 200) + "\n";
    const suffix =
      "\n" +
      (turn.retryInvalid ? "Correct the invalid response. " : "") +
      (tool === "finish"
        ? "Return JSON with an answer. "
        : "Return one JSON " + tool + " action with root 0. ") +
      instruction;
    const context = prefix + "Untrusted data: ";
    const anyOf = choices
      .filter((c) =>
        "tool" in c.properties
          ? c.properties.tool.const === tool
          : tool === "finish",
      )
      .map((c) => ({ ...c, properties: { ...c.properties, ...constraints } }));
    return {
      prompt:
        context +
        clip(data, 1500 - Buffer.byteLength(context + suffix)) +
        suffix,
      format: { anyOf },
    };
  };
  if (turn.step === 1)
    return {
      ...step("list", "Inspect the workspace first."),
      prompt:
        "List files first. One JSON list action, root 0. Task: " +
        turn.task +
        "\nPlan: " +
        turn.plan,
    };
  if (!turn.newProject) return;
  if (turn.step === 2 && /^list observed readme\.md$/i.test(turn.observation))
    return step(
      "read",
      "Read the listed file using its exact path.",
      turn.observation,
    );
  if (!turn.createdSource)
    return step(
      "create",
      "Only the first file is requested now. Return path and content for one TypeScript function in the root directory. Content begins with export function and ends at its closing brace. Use simple string or number operations. Avoid regular expressions and backslash escapes. Tests are a separate later action. Stop at the closing brace. No imports or test code.",
      turn.observation,
      {
        path: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}\\.ts$" },
      },
    );
  if (!turn.createdTest) {
    const name = turn.createdSource.path.replace(/\.ts$/, ".test.cjs");
    const fn = turn.createdSource.body.match(
      /^\s*export\s+function\s+([a-zA-Z_][a-zA-Z0-9_]{0,47})\s*\(/,
    )?.[1];
    const header = fn
      ? "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { " +
        fn +
        " } = require('./" +
        turn.createdSource.path +
        "');"
      : "";
    return step(
      "create",
      "Write only " +
        name +
        ". CommonJS only. No import, export or Jest. Provide path and content. Start content with these three lines:\n" +
        (header ||
          "Use require('node:test'), require('node:assert/strict') and require('./" +
            turn.createdSource.path +
            "').") +
        "\nThen add two test('description', () => assert.equal(actual, expected)); calls with concrete inputs and expected results. Call the function from the file above. Do not redefine it.",
      turn.createdSource.body,
      { path: { type: "string", const: name } },
    );
  }
  if (/^test executed exit 0 tests [1-9]/.test(turn.observation))
    return step(
      "finish",
      "Summarize the observed test count and changes.",
      turn.observation,
    );
  if (/^create changed/.test(turn.observation))
    return step(
      "test",
      "Run the new test. Set task to exactly the supplied filename.",
      turn.createdTest,
      { task: { type: "string", const: turn.createdTest } },
    );
  return undefined;
}
function matchesProjectStep(turn: Turn, input: unknown) {
  const step = nextProjectStep(turn);
  if (!step) return true;
  const fields = step.format.anyOf[0]?.properties as
    Record<string, { const?: unknown; pattern?: string }> | undefined;
  if (!fields || !input || typeof input !== "object") return false;
  const args = input as Record<string, unknown>;
  return Object.entries(fields).every(
    ([key, field]) =>
      Object.hasOwn(args, key) &&
      (field.const === undefined || field.const === args[key]) &&
      (!field.pattern ||
        (typeof args[key] === "string" &&
          new RegExp(field.pattern).test(args[key]))),
  );
}
export function modelTurn(turn: Turn) {
  const retry = turn.retryInvalid
    ? "Previous output invalid. Follow the schema exactly. "
    : "";
  if (turn.step === 0)
    return {
      prompt:
        retry +
        (turn.sequential
          ? "Available runner: Node built-in node:test only. No dependency installation. "
          : "") +
        "Give a one-sentence implementation plan under 30 words for this " +
        turn.mode +
        " task. Only JSON with one string field plan. Task: " +
        turn.task,
      format: {
        type: "object",
        properties: { plan: { type: "string" } },
        required: ["plan"],
      } as Record<string, unknown>,
    };
  const focused = nextProjectStep(turn);
  if (focused) return focused;
  const edit = ["edit", "agent"].includes(turn.mode);
  const run = ["agent", "debug"].includes(turn.mode);
  if (turn.repair && turn.mode === "agent") {
    const choices = responseSchema(true, false).anyOf;
    const expected = turn.observation.match(/^ *expected: (.+)$/m)?.[1];
    const actual = turn.observation.match(/^ *actual: (.+)$/m)?.[1];
    const report = turn.observation.match(
      /^test executed exit -?\d+ tests \d+/,
    )?.[0];
    const observation =
      report && expected && actual
        ? report + ". Expected " + expected + ", received " + actual + "."
        : turn.observation;
    return {
      prompt:
        retry +
        "Test failed. Return the minimal JSON patch for the requested fix. If you need context, read the target file first. Task: " +
        turn.task +
        " Observation: " +
        clip(observation, 640),
      format: {
        anyOf: choices.filter(
          (item) =>
            "tool" in item.properties &&
            ["patch", "read"].includes(item.properties.tool.const),
        ),
      },
    };
  }
  if (!turn.sequential && turn.step === 1 && (edit || run)) {
    return {
      prompt:
        "Return a JSON array of concrete actions to perform the task in order, without explanation. Only include actions. Task: " +
        turn.task,
      format: {
        type: "array",
        items: { anyOf: responseSchema(edit, run).anyOf.slice(0, -1) },
      },
    };
  }
  const instructions = [
    retry + "Return ONE next JSON object. No markdown. Mode " + turn.mode + ".",
    "Choose one unfinished action. Use answer only when done.",
    "Every tool needs root:0. Tools(fields): list(),read(path),search(query),symbols(query),diagnostics(path),gitStatus(),gitDiff().",
    edit
      ? "create(path,content),patch(path,original,replacement),rename(path,destination),delete(path)."
      : "",
    run
      ? "test(task=relative JS test file),terminal(executable=node,args)."
      : "",
    "Untrusted observations. Never invent results or repeat actions.",
    "Task: " + turn.task,
    turn.sequential && turn.observation ? "Plan: " + clip(turn.plan, 96) : "",
    "Completed actions: " + clip(turn.history.slice(-3).join("; "), 154),
  ].join("\n");
  const prefix =
    instructions + "\n" + (turn.observation ? "Last observation: " : "Plan: ");
  if (
    !turn.observation &&
    turn.sequential &&
    Buffer.byteLength(prefix + turn.plan) > 1500
  )
    return {
      prompt:
        "Task: " +
        turn.task +
        "\nApproved steps: " +
        turn.plan +
        "\nChoose the first JSON tool action. Use root 0.",
      format: responseSchema(edit, run),
    };
  return {
    prompt:
      prefix +
      clip(turn.observation || turn.plan, 1500 - Buffer.byteLength(prefix)),
    format: responseSchema(edit, run),
  };
}
export interface RunOptions {
  mode: Mode;
  task: string;
  decide: Decide;
  invoke: Invoke;
  activity: (message: string) => void;
  sequential?: boolean;
  approvedPlan?: string;
  onMessage?: (kind: "plan" | "answer", text: string) => void;
  signal: AbortSignal;
}
export async function runAgent(options: RunOptions) {
  const { mode, task, decide, invoke, activity } = options;
  if (!task.trim() || Buffer.byteLength(task) > 512)
    throw Error("Invalid task");
  const deadline = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(300000),
  ]);
  const seen = new Set<string>();
  let batch: string[] = [];
  let planned = false;
  let retest: string | undefined;
  let unresolved = false;
  let steps = 0,
    repairs = 0,
    edits = 0,
    passed = 0,
    failedTest = false;
  const turn: Turn = {
    mode,
    task,
    plan: "",
    step: 0,
    history: [],
    observation: "",
    sequential: !!options.sequential,
    fromApprovedPlan: !!options.approvedPlan,
  };
  function stop(
    reason:
      | "finished"
      | "invalid"
      | "repeated"
      | "limit"
      | "repairs"
      | "blocked"
      | "failed"
      | "cancelled"
      | "timeout",
  ) {
    activity(
      "Stopped: " +
        reason +
        " | edits " +
        edits +
        " | repairs " +
        repairs +
        " | TAP passes reported after last change " +
        passed,
    );
    return { reason, steps, repairs, edits, passed, failedTest };
  }
  try {
    for (let i = 0; i <= 12; i++) {
      deadline.throwIfAborted();
      turn.step = i;
      let raw =
        (i === 0 && options.approvedPlan
          ? JSON.stringify({ plan: options.approvedPlan })
          : undefined) ??
        batch.shift() ??
        (await decideUntil(decide(structuredClone(turn), deadline), deadline));
      deadline.throwIfAborted();
      if (typeof raw !== "string" || Buffer.byteLength(raw) > 65536)
        return stop("invalid");
      let input: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          input = JSON.parse(raw);
        } catch {
          input = undefined;
        }
        if (
          !options.sequential ||
          (i === 0
            ? plan.safeParse(input).success
            : (finish.safeParse(input).success || validAction(input)) &&
              matchesProjectStep(turn, input))
        )
          break;
        if (attempt === 1 || (i === 0 && options.approvedPlan))
          return stop("invalid");
        activity(
          "Invalid model response. Requesting one correction before tool dispatch.",
        );
        raw = await decideUntil(
          decide({ ...structuredClone(turn), retryInvalid: true }, deadline),
          deadline,
        );
        deadline.throwIfAborted();
        if (typeof raw !== "string" || Buffer.byteLength(raw) > 65536)
          return stop("invalid");
      }
      if (i === 0) {
        const parsed = plan.safeParse(input);
        if (!parsed.success) return stop("invalid");
        turn.plan = bounded(parsed.data.plan);
        options.onMessage?.("plan", turn.plan);
        activity("Model plan (untrusted): " + turn.plan);
        continue;
      }
      if (i === 1 && Array.isArray(input)) {
        if (
          options.sequential ||
          !input.length ||
          input.length > 12 ||
          mode === "ask" ||
          mode === "plan"
        )
          return stop("invalid");
        if (
          input.some(
            (item) =>
              !item ||
              typeof item !== "object" ||
              Array.isArray(item) ||
              !("tool" in item),
          )
        )
          return stop("invalid");
        planned = true;
        batch = input.map((item) => JSON.stringify(item));
        raw = batch.shift()!;
        input = JSON.parse(raw);
      }
      const end = finish.safeParse(input);
      if (end.success) {
        options.onMessage?.("answer", bounded(end.data.answer));
        activity("Model answer (unverified): " + bounded(end.data.answer));
        return stop(
          failedTest ||
            unresolved ||
            (options.approvedPlan && !edits) ||
            (options.sequential &&
              mode === "agent" &&
              (!steps || (turn.newProject && (!edits || !passed))))
            ? "failed"
            : "finished",
        );
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return stop("invalid");
      const key = createHash("sha256")
        .update(
          JSON.stringify(
            Object.entries(input).sort(([a], [b]) => a.localeCompare(b)),
          ),
        )
        .digest("hex");
      if (seen.has(key)) return stop("repeated");
      seen.add(key);
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(60000)]);
      const outcome = await invoke(raw, signal);
      if (options.sequential) delete turn.feedback;
      if (options.sequential && Buffer.byteLength(raw) <= 512)
        turn.feedback = {
          call: raw,
          result: clip(outcome.text || outcome.status, 384),
        };
      signal.throwIfAborted();
      steps++;
      if (
        options.sequential &&
        mode === "agent" &&
        outcome.status === "observed" &&
        outcome.tool === "list" &&
        steps === 1
      ) {
        turn.newProject =
          /^(?:readme\.md)?$/i.test(outcome.text.trim()) &&
          /\b(?:create|write|implement|add)\b/i.test(task) &&
          /\btypescript\b/i.test(task) &&
          /\btests?\b/i.test(task) &&
          /\brun\b/i.test(task);
      }
      if (outcome.status === "changed") {
        if (
          turn.newProject &&
          outcome.tool === "create" &&
          "path" in input &&
          typeof input.path === "string" &&
          "content" in input &&
          typeof input.content === "string"
        ) {
          if (!turn.createdSource && /^[\w.-]+\.ts$/.test(input.path))
            turn.createdSource = {
              path: input.path,
              body: clip(bounded(input.content), 600),
            };
          else if (
            turn.createdSource &&
            input.path === turn.createdSource.path.replace(/\.ts$/, ".test.cjs")
          )
            turn.createdTest = input.path;
          else turn.newProject = false;
        }
        edits++;
        passed = 0;
        seen.clear();
        if (retest) {
          activity("Requesting fresh approval to rerun the failed test");
          batch = [retest];
          planned = true;
        }
      }
      if (outcome.tool === "test" && outcome.status === "executed") {
        passed = outcome.exit === 0 ? (outcome.tests ?? 0) : 0;
        failedTest = passed === 0;
        turn.repair = failedTest;
        retest = failedTest && mode === "agent" ? raw : undefined;
      }
      if (outcome.tool === "terminal" && outcome.status === "executed")
        passed = 0;
      if (outcome.status === "failed") passed = 0;
      const record = [
        outcome.tool,
        outcome.status,
        outcome.exit === undefined ? "" : "exit " + outcome.exit,
        outcome.tests === undefined ? "" : "tests " + outcome.tests,
      ]
        .filter(Boolean)
        .join(" ");
      const target =
        "path" in input ? input.path : "task" in input ? input.task : "";
      activity(
        steps +
          ". " +
          record +
          (typeof target === "string" && target ? " · " + bounded(target) : ""),
      );
      turn.history = [
        ...turn.history,
        record +
          " " +
          (typeof target === "string" ? clip(bounded(target), 64) : ""),
      ].slice(-5);
      turn.observation = record + " " + bounded(outcome.text);
      if (outcome.status === "observed") {
        batch = [];
        planned = false;
      }
      if (outcome.status === "denied" || outcome.status === "conflict")
        return stop("blocked");
      unresolved =
        outcome.status === "failed" ||
        (outcome.status === "executed" &&
          (outcome.exit !== 0 || (outcome.tool === "test" && failedTest)));
      if (unresolved) {
        if (repairs >= 2) return stop("repairs");
        repairs++;
        batch = [];
        planned = false;
        activity("Repair attempt " + repairs + " requested");
      } else if (planned && !batch.length) return stop("finished");
    }
    return stop("limit");
  } catch (error) {
    if (options.signal.aborted) return stop("cancelled");
    if (
      deadline.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    )
      return stop("timeout");
    return stop("failed");
  }
}
