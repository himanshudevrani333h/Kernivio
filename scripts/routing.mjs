import * as core from "../packages/inference-core/dist/index.js";
import { freemem, totalmem } from "node:os";
import assert from "node:assert/strict";
const model = core.registry[0];
const provider = new core.Ollama();
const flag = process.argv[2];
const signal = AbortSignal.timeout(480000);
const initial = await provider.inspect(signal);
assert.ok(
  core.available(model, initial.installed),
  "Install the verified 0.5B revision first.",
);
assert.equal(
  initial.running.length,
  0,
  "Use an idle isolated test runtime for cold starts.",
);
const tasks = [
  {
    task: "completion",
    input: {
      prefix: "function multiply(a, b) {\n  return ",
      suffix: ";\n}",
      multiline: false,
    },
    check: (s) => /^(a\*b|b\*a);?$/.test(s.replace(/\s/g, "")),
  },
  {
    task: "edit",
    prompt:
      "Fix this JavaScript bug. function increment(n) { return n - 1; } Return only the corrected expression after return, as a string in JSON field answer.",
    check: (s) => /^(n\+1|1\+n);?$/.test(s.replace(/\s/g, "")),
  },
  {
    task: "review",
    prompt:
      "Which line has an off-by-one bug? 1: let sum = 0; 2: for (let i=0;i<=xs.length;i++) { 3: sum += xs[i]; 4: } Return just the line number as a string in JSON field answer.",
    check: (s) => s.trim() === "2",
  },
  {
    task: "chat",
    prompt:
      "What does JavaScript [1,2,3].filter(n=>n%2).map(n=>n*2) return? Give only the compact array as a string in JSON field answer.",
    check: (s) => s.replace(/\s/g, "") === "[2,6]",
  },
];
const format = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
console.log(
  "Runtime",
  initial.version,
  "total MiB",
  Math.round(totalmem() / core.MiB),
  "free MiB",
  Math.round(freemem() / core.MiB),
);
for (const policy of flag ? [flag] : ["baseline", "adaptive"]) {
  assert.ok(["baseline", "adaptive", "larger"].includes(policy));
  if (policy === "baseline") {
    // The fixed arm bypasses LocalRouter. Keep its cold load within the same reserve.
    const required = core.estimatedBytes(model, model.context) + 256 * core.MiB;
    assert.ok(freemem() >= required, "Insufficient RAM for cold baseline");
  }
  const router =
    policy === "baseline"
      ? undefined
      : new core.LocalRouter(provider, () =>
          policy === "larger" ? { pin: core.registry[1].digest } : {},
        );
  const used = new Set();
  let previous,
    switches = 0,
    passed = 0,
    elapsed = 0;
  try {
    for (const item of tasks) {
      const start = performance.now();
      let route = { model, context: model.context };
      const selected = (choice) => {
        route = choice;
        used.add(choice.model);
      };
      if (!router) selected(route);
      let text = "",
        invalid,
        first;
      const emit = (s) => {
        first ??= performance.now() - start;
        text += s;
      };
      if (item.input)
        text = router
          ? await router.infill(item.input, signal, selected)
          : await provider.infill(model, item.input, signal);
      else {
        const messages = [{ role: "user", content: item.prompt }];
        const result = router
          ? await router.chat(
              item.task,
              messages,
              signal,
              emit,
              format,
              selected,
            )
          : await provider.chat(model, messages, signal, emit, format);
        try {
          if (result.truncated) invalid = "truncated";
          else {
            text = JSON.parse(text)?.answer;
            if (typeof text !== "string") invalid = "missing-string";
          }
        } catch {
          invalid = "invalid-json";
        }
      }
      const time = Math.round(performance.now() - start);
      elapsed += time;
      const ok = !invalid && item.check(text);
      if (ok) passed++;
      if (previous && previous !== route.model.digest) switches++;
      previous = route.model.digest;
      const response = await fetch("http://127.0.0.1:11434/api/ps", {
        redirect: "error",
        signal,
      });
      assert.ok(response.ok, "Cannot measure local residency");
      const running = (await response.json()).models;
      const resident = running.find((m) => m.digest === route.model.digest);
      assert.ok(resident, "Selected model missing from residency sample");
      console.log(
        policy,
        item.task,
        route.model.name,
        "ctx",
        route.context,
        "ms",
        time,
        "first",
        first ? Math.round(first) : "n/a",
        "result",
        ok ? "pass" : (invalid ?? "mismatch"),
        "warm",
        route.warm ?? "fixed",
        "pressure",
        route.pressure ?? "fixed",
        "resident",
        resident?.size,
        "vram",
        resident?.size_vram,
        "active",
        running.length,
      );
      assert.ok(running.length <= 1, "Expected single-residency test runtime");
    }
    console.log(
      policy,
      "passed",
      passed,
      "of",
      tasks.length,
      "elapsed ms",
      elapsed,
      "switches",
      switches,
    );
  } finally {
    for (const m of used)
      if (core.available(m, (await provider.inspect(signal)).running))
        await provider.unload(m, signal);
    for (
      let i = 0;
      i < 40 && (await provider.inspect(signal)).running.length;
      i++
    )
      await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      (await provider.inspect(signal)).running.length,
      0,
      "Test runtime still busy",
    );
  }
}
