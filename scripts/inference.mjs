import assert from "node:assert/strict";
import { profile } from "../packages/hardware-profiler/dist/index.js";
import {
  Ollama,
  registry,
  available,
  routes,
} from "../packages/inference-core/dist/index.js";
const model = registry[0];
const signal = AbortSignal.timeout(1800000);
const hardware = await profile("local", signal);
const ollama = new Ollama();
const initial = await ollama.inspect(signal);
console.log(
  "Version",
  initial.version,
  "verified installed",
  available(model, initial.installed),
  "route",
  routes(hardware, initial)[0]?.model.name,
);
if (!available(model, initial.installed)) {
  if (process.argv[2] !== "--approve-0.5b")
    throw Error("Model missing; no pull authorized.");
  let last = "";
  await ollama.install(
    model,
    hardware.homeDiskFreeBytes,
    true,
    signal,
    (text) => {
      if (text !== last) {
        console.log(text);
        last = text;
      }
    },
  );
}
const metrics = await ollama.run(
  {
    hardware,
    modelRevision: model.digest,
    quantization: model.quantization,
    contextTokens: model.context,
    backend: model.backend,
  },
  signal,
);
console.log(metrics);
const offline = new Ollama((url, options) => {
  assert.equal(new URL(url).origin, "http://127.0.0.1:11434");
  assert.notEqual(new URL(url).pathname, "/api/pull");
  return fetch(url, options);
});
const controller = new AbortController();
await assert.rejects(
  offline.generate(model, "Explain a loop in detail.", controller.signal, () =>
    controller.abort(),
  ),
  { name: "AbortError" },
);
console.log("Cancelled at first token");
await offline.unload(model, signal);
const chunks = [];
await offline.install(model, null, false, signal, () => assert.fail());
await offline.generate(
  model,
  "Write Python code to add two numbers.",
  signal,
  (text) => chunks.push(text),
);
assert.ok(chunks.length > 1);
console.log(
  "Local reuse:",
  chunks.length,
  "chunks:",
  chunks.join("").slice(0, 180),
);
await offline.unload(model, signal);
assert.equal(available(model, (await offline.inspect(signal)).running), false);
console.log("Unloaded");
