import {
  Autocomplete,
  percentiles,
} from "../packages/autocomplete-engine/dist/index.js";
import {
  Ollama,
  registry,
  available,
} from "../packages/inference-core/dist/index.js";
import assert from "node:assert/strict";
const ollama = new Ollama();
const model = registry[0];
const engine = new Autocomplete();
const signal = AbortSignal.timeout(180000);
const inventory = await ollama.inspect(signal);
assert.ok(
  available(model, inventory.installed),
  "Install the pinned 0.5B model first.",
);
console.log(
  "Runtime",
  inventory.version,
  model.name,
  model.digest,
  model.context,
);
const samples = [],
  baseline = [];
let empty = 0,
  multi = 0;
const fixtures = [
  ["add", "+"],
  ["subtract", "-"],
  ["multiply", "*"],
  ["divide", "/"],
  ["modulo", "%"],
];
for (let i = 0; i < 20; i++) {
  const [name, op] = fixtures[i % fixtures.length];
  const multiline = i % 2 === 1;
  const context =
    i % 4 === 3
      ? {
          language: "typescript",
          before:
            "// Pair " +
            i +
            "\nfunction sum(values: number[]) {\n  let total = 0;\n  ",
          after: "\n  return total;\n}",
          header: "",
          multiline: true,
        }
      : {
          language: "typescript",
          before:
            "// Use " +
            op +
            " for pair " +
            i +
            "\nfunction " +
            name +
            "(x: number, y: number) {\n  " +
            (multiline ? "" : "return "),
          after: "\n}",
          header: "",
          multiline,
        };
  const start = performance.now();
  const text = await engine.suggest(
    {
      document: "synthetic",
      version: i,
      offset: context.before.length,
      context,
      delayMs: 250,
      current: () => true,
      resolve: async (s) => {
        const state = await ollama.inspect(s);
        assert.ok(available(model, state.installed));
        return {
          digest: model.digest,
          fill: (f, abort) => ollama.infill(model, f, abort),
        };
      },
    },
    signal,
  );
  const ms = Math.round(performance.now() - start);
  if (!text) {
    empty++;
    continue;
  }
  assert.ok(!text.includes("\n}"));
  if (text.includes("\n")) multi++;
  samples.push(ms);
  const hit = performance.now();
  const again = await engine.suggest(
    {
      document: "synthetic",
      version: i,
      offset: context.before.length,
      context,
      delayMs: 250,
      current: () => true,
      resolve: async (s) => {
        const state = await ollama.inspect(s);
        assert.ok(available(model, state.installed));
        return {
          digest: model.digest,
          fill: () => assert.fail("expected cache hit"),
        };
      },
    },
    signal,
  );
  assert.equal(again, text);
  baseline.push(Math.round(performance.now() - hit));
}
console.log(
  JSON.stringify({
    uncached: percentiles(samples),
    cached: percentiles(baseline),
    singleLineMode: percentiles(samples.filter((_, i) => i % 2 === 0)),
    multilineMode: percentiles(samples.filter((_, i) => i % 2 === 1)),
    empty,
    multilineOutputs: multi,
    samples,
  }),
);
assert.equal(samples.length, 20);
assert.ok(multi > 0);
