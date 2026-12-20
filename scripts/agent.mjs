import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  createTools,
  runAgent,
  modelTurn,
} from "../packages/agent-core/dist/index.js";
import { Ollama, registry } from "../packages/inference-core/dist/index.js";

const provider = new Ollama();
const model = registry[0];
const root = await mkdtemp(join(tmpdir(), "kernivio-live-"));
const session = Symbol();
const signal = AbortSignal.timeout(180000);
const task =
  "Create add.cjs with exactly module.exports = (a,b) => a + b; then create twice.cjs with exactly module.exports = x => 2 * x; then call test with task arithmetic.test.cjs.";
const allowed = new Map([
  ["add.cjs", "module.exports=(a,b)=>a+b;"],
  ["twice.cjs", "module.exports=x=>2*x;"],
]);
const start = performance.now();
try {
  await writeFile(join(root, "untouched.js"), "// user");
  const fixture =
    "const test=require('node:test');const assert=require('node:assert/strict');test('addition',()=>assert.equal(require('./add.cjs')(2,3),5));test('double',()=>assert.equal(require('./twice.cjs')(7),14));";
  await writeFile(join(root, "arithmetic.test.cjs"), fixture);
  const sum =
    "const test=require('node:test');const assert=require('node:assert/strict');test('sum',()=>assert.equal(require('./math.cjs')(3,2),5));";
  await writeFile(join(root, "sum.test.cjs"), sum);
  await writeFile(join(root, "math.cjs"), "module.exports=(a,b)=>a-b;");
  let repairing = false;
  const tools = await createTools({
    paths: [root],
    scope: () => ({
      mode: "agent",
      session,
      trusted: true,
      local: true,
      roots: [0],
    }),
    node: process.execPath,
    git: "",
    clean: () => true,
    approve: async (review) =>
      repairing
        ? review.kind === "command"
          ? review.operation === "test" &&
            review.args.at(-1) === join(root, "sum.test.cjs") &&
            (await readFile(join(root, "sum.test.cjs"), "utf8")) === sum
          : review.operation === "patch" &&
            review.entries.length === 1 &&
            review.entries[0].path === "math.cjs" &&
            review.entries[0].after.text.replaceAll(" ", "") ===
              "module.exports=(a,b)=>a+b;"
        : review.kind === "command"
          ? review.operation === "test" &&
            review.args.at(-1) === join(root, "arithmetic.test.cjs") &&
            (await readFile(join(root, "arithmetic.test.cjs"), "utf8")) ===
              fixture
          : review.operation === "create" &&
            review.entries.length === 1 &&
            allowed.has(review.entries[0].path) &&
            allowed.get(review.entries[0].path) ===
              review.entries[0].after?.text?.replaceAll(" ", "").trim(),
    diagnostics: async () => "unavailable",
    lookup: async () => "unavailable",
  });
  const options = {
    mode: "agent",
    task,
    signal,
    invoke: tools.invoke,
    activity: (message) => {
      if (!message.startsWith("Model")) console.log(message);
    },
    decide: async (turn, abort) => {
      const { prompt, format } = modelTurn(turn);
      let reply = "";
      const response = await provider.chat(
        model,
        [{ role: "user", content: prompt }],
        abort,
        (s) => {
          reply += s;
        },
        format,
      );
      assert.equal(response.truncated, false);
      return reply;
    },
  };
  const result = await runAgent(options);
  assert.equal(result.edits, 2);
  assert.equal(result.passed, 2);
  for (const [file, text] of allowed)
    assert.equal(
      (await readFile(join(root, file), "utf8")).replaceAll(" ", "").trim(),
      text,
    );
  assert.equal(await readFile(join(root, "untouched.js"), "utf8"), "// user");
  assert.equal(result.reason, "finished");
  console.log("Local two-file task verified in ms", performance.now() - start);
  repairing = true;
  const repairStart = performance.now();
  const exits = [];
  const repaired = await runAgent({
    ...options,
    task: "Test sum.test.cjs first. Fix subtraction in math.cjs by changing a-b to a+b.",
    invoke: async (raw, abort) => {
      const out = await tools.invoke(raw, abort);
      if (out.exit !== undefined) exits.push(out.exit);
      return out;
    },
  });
  assert.deepEqual(exits, [1, 0]);
  assert.equal(repaired.passed, 1);
  assert.equal(repaired.edits, 1);
  assert.equal(repaired.reason, "finished");
  console.log(
    "Local fail-repair-retest verified in ms",
    performance.now() - repairStart,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
