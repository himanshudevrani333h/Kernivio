import { z } from "zod";
import { responseSchema } from "./loop.js";
type Stage = "plan" | "list" | "read" | "patch" | "test" | "result";
type Send = (
  text: string,
  format: Record<string, unknown>,
  feedback?: { call: string; result: string },
) => Promise<string>;

// Never dispatch benchmark actions. Check the model's interpretation of each fixture.
export async function probeAgent(
  send: Send,
  step: (s: Stage) => void = () => {},
) {
  const task =
    "Change count.ts to return 2 instead of 1. List files, read the source, patch the return statement, run count.test.js, then report the test result.";
  step("plan");
  const raw = await send(
    "Return JSON with a plan string. One sentence of under twelve words. Summarize: " +
      task,
    {
      type: "object",
      properties: { plan: { type: "string", maxLength: 120 } },
      required: ["plan"],
      additionalProperties: false,
    },
  );
  z.strictObject({ plan: z.string().trim().min(4).max(1024) }).parse(
    JSON.parse(raw),
  );
  const options = responseSchema(true, true).anyOf;
  const menu = (...names: string[]) => ({
    anyOf: options.filter((i) =>
      names.includes(
        "tool" in i.properties ? i.properties.tool.const : "finish",
      ),
    ),
  });
  const base = { root: z.literal(0) };
  let feedback: { call: string; result: string } | undefined;
  async function action(
    stage: Stage,
    prompt: string,
    choices: string[],
    validator: z.ZodType,
    result: string,
  ) {
    step(stage);
    const call = await send(
      "Select one tool. " +
        prompt +
        (feedback ? " Previous result: " + feedback.result : ""),
      menu(...choices),
      feedback,
    );
    validator.parse(JSON.parse(call));
    feedback = { call, result };
  }
  await action(
    "list",
    task + " Start with list.",
    ["list", "read"],
    z.strictObject({ ...base, tool: z.literal("list") }),
    "count.ts, count.test.js",
  );
  await action(
    "read",
    "Read the TypeScript source file from the list. Use read(path).",
    ["read", "list"],
    z.strictObject({
      ...base,
      tool: z.literal("read"),
      path: z.literal("count.ts"),
    }),
    "count.ts: function count() { return 1; }",
  );
  await action(
    "patch",
    "Use patch(path, original, replacement) on count.ts. Replace exactly 'return 1;' with 'return 2;'.",
    ["patch", "read"],
    z.strictObject({
      ...base,
      tool: z.literal("patch"),
      path: z.literal("count.ts"),
      original: z.literal("return 1;"),
      replacement: z.literal("return 2;"),
    }),
    "count.test.js",
  );
  await action(
    "test",
    "Run test. Set task to the test file name from the previous result, with no other text.",
    ["test", "read"],
    z.strictObject({
      ...base,
      tool: z.literal("test"),
      task: z.literal("count.test.js"),
    }),
    "tests passed: 2",
  );
  step("result");
  const end = z
    .strictObject({ answer: z.string().max(1024) })
    .parse(
      JSON.parse(
        await send(
          "Finish now. Return only an answer string in JSON, summarizing the test output in the form '<number> tests passed'. Output: " +
            feedback?.result,
          menu("finish"),
          feedback,
        ),
      ),
    );
  return (
    /\b(2|two)\b/i.test(end.answer) &&
    /pass|success/i.test(end.answer) &&
    !/fail(?:ed)?\b/i.test(end.answer)
  );
}
