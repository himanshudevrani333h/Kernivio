import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  Ollama,
  embeddingModel,
  MiB,
  registry,
  routes,
  requiredDisk,
} from "../packages/inference-core/src/index";
import type { Capability } from "../packages/hardware-profiler/src/index";
const model = registry[0]!;
const larger = registry[1]!;
const signal = new AbortController().signal;
const manifest = readFileSync(
  new URL("./fixtures/ollama.manifest", import.meta.url),
);
const empty = () => Response.json({ models: [] });
const installed = () => Response.json({ models: [model] });
const ok = () => new Response('{"status":"success"}');
const quiet = () => {};
it("checks local embedding identity and shape before accepting vectors", async () => {
  const tag = (extra = {}) =>
    Response.json({ models: [{ ...embeddingModel, ...extra }] });
  for (const extra of [
    { digest: "unknown" },
    { remote_host: "external" },
    { remote_model: "cloud" },
  ]) {
    const { provider, calls } = server(tag(extra));
    await expect(provider.embed(["query"], signal)).rejects.toThrow(/Verified/);
    expect(calls).toHaveLength(1);
  }
  const { provider, calls } = server(
    tag(),
    Response.json({ model: embeddingModel.name, embeddings: [[1, 2]] }),
  );
  await expect(provider.embed(["query"], signal)).rejects.toThrow();
  expect(calls).toEqual([
    "http://127.0.0.1:11434/api/tags",
    "http://127.0.0.1:11434/api/embed",
  ]);
  await expect(provider.embed(["🌱".repeat(61)], signal)).rejects.toThrow(
    /batch/,
  );
  await expect(
    provider.embed(["query"], AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(2);
});
function server(...responses: Response[]) {
  const calls: string[] = [];
  const provider = new Ollama(async (url, options) => {
    expect(options?.redirect).toBe("error");
    expect(options?.credentials).toBe("omit");
    calls.push(String(url));
    const response = responses.shift();
    if (!response) throw Error("unexpected request");
    return response;
  });
  return { provider, calls };
}
it("fails without a runtime and never tries a fallback", async () => {
  const request = vi.fn(async () => {
    throw Error("unreachable");
  });
  await expect(new Ollama(request).inspect(signal)).rejects.toThrow(
    "unreachable",
  );
  expect(request).toHaveBeenCalledTimes(1);
});
it.each([
  [null, true],
  [1, true],
  [999999999, false],
] as const)("requires disk and approval: %s %s", async (space, consent) => {
  const { provider, calls } = server(empty());
  await expect(
    provider.install(model, space, consent, signal, quiet),
  ).rejects.toThrow(/disk|approval/);
  expect(calls).toEqual(["http://127.0.0.1:11434/api/tags"]);
});
it("reuses local model without approval or registry traffic", async () => {
  const { provider, calls } = server(installed());
  await provider.install(model, null, false, signal, quiet);
  expect(calls).toHaveLength(1);
});
it("refuses a changed manifest before pull", async () => {
  const { provider, calls } = server(empty(), new Response("changed"));
  await expect(
    provider.install(model, requiredDisk(model), true, signal, quiet),
  ).rejects.toThrow(/verified/);
  expect(calls).toHaveLength(2);
});
it("checks the installed digest after a successful pull", async () => {
  const { provider } = server(
    empty(),
    new Response(manifest),
    empty(),
    ok(),
    Response.json({ models: [{ ...model, digest: "changed" }] }),
  );
  await expect(
    provider.install(model, requiredDisk(model), true, signal, quiet),
  ).rejects.toThrow(/digest/);
});
it.each(['{"error":"private details"}', '{"status":"pulling"}', "bad json"])(
  "does not accept failed or incomplete pulls: %s",
  async (body) => {
    const { provider } = server(
      empty(),
      new Response(manifest),
      empty(),
      new Response(body),
    );
    await expect(
      provider.install(model, requiredDisk(model), true, signal, quiet),
    ).rejects.toThrow();
  },
);
it("cancels a download mid-stream before success verification", async () => {
  const controller = new AbortController();
  const { provider, calls } = server(
    empty(),
    new Response(manifest),
    empty(),
    new Response(
      '{"status":"pulling","completed":1,"total":2}\n{"status":"success"}\n',
    ),
  );
  await expect(
    provider.install(
      model,
      requiredDisk(model),
      true,
      controller.signal,
      (p) => {
        expect(p).toBe("Layer 50%");
        controller.abort();
      },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(4);
});
it("handles UTF8 split over chunks and a final frame without newline", async () => {
  const bytes = new TextEncoder().encode(
    '{"response":"\u03bb","done":false}\r\n{"response":"!","done":true}',
  );
  const response = new Response(
    new ReadableStream({
      start(c) {
        for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    }),
  );
  const { provider } = server(installed(), response);
  const chunks: string[] = [];
  await provider.generate(model, "test", signal, (t) => chunks.push(t));
  expect(chunks.join("")).toBe("\u03bb!");
});
it("rejects cloud aliases and unknown revisions before sending a prompt", async () => {
  for (const change of [{ remote_host: "example.org" }, { digest: "other" }]) {
    const { provider, calls } = server(
      Response.json({ models: [{ ...model, ...change }] }),
    );
    await expect(
      provider.generate(model, "private", signal, quiet),
    ).rejects.toThrow(/blocked/);
    expect(calls).toHaveLength(1);
  }
});
it("surfaces OOM without exposing provider errors or retrying remotely", async () => {
  const { provider, calls } = server(
    installed(),
    new Response('{"error":"out of memory private"}'),
  );
  await expect(provider.generate(model, "test", signal, quiet)).rejects.toThrow(
    /^Not enough memory\. Unload unused models or choose a smaller model\.$/,
  );
  expect(calls).toHaveLength(2);
});
it("rejects truncated generation", async () => {
  const { provider } = server(
    installed(),
    new Response('{"response":"x","done":false}'),
  );
  await expect(provider.generate(model, "test", signal, quiet)).rejects.toThrow(
    /Incomplete/,
  );
});
const machine: Capability = {
  host: "local",
  platform: "darwin",
  architecture: "arm64",
  unified: true,
  cpu: null,
  threads: null,
  freeBytes: 4096 * MiB,
  ramBytes: 8192 * MiB,
  gpus: [],
  power: null,
  homeDiskFreeBytes: 3000 * MiB,
};
const state = { version: "1.0.0", installed: [], running: [] };
it("respects remote and unknown memory boundaries", () => {
  expect(() => routes({ ...machine, host: "remote" }, state)).toThrow(/remote/);
  expect(
    routes({ ...machine, freeBytes: null }, state).every((r) => r.reason),
  ).toBe(true);
});
it("does not double count unified memory", () => {
  expect(
    routes(
      {
        ...machine,
        freeBytes: 512 * MiB,
        gpus: [
          {
            name: "GPU",
            driver: null,
            dedicatedBytes: null,
            sharedBytes: 8192 * MiB,
            backendHint: "Metal",
          },
        ],
      },
      state,
    ).every((r) => r.reason),
  ).toBe(true);
});
it("prefers warm then measured cost, and avoids unnecessary downloads", () => {
  const timings = { [model.digest]: 400, [larger.digest]: 700 };
  const both = { ...state, installed: [model, larger] };
  expect(routes(machine, both, timings)[0]?.model).toBe(model);
  expect(
    routes(machine, { ...both, running: [larger] }, timings)[0]?.model,
  ).toBe(larger);
  expect(routes(machine, { ...state, installed: [model] })[0]?.model).toBe(
    model,
  );
});

it("requires matching deletion approval and verifies removal without touching a real runtime", async () => {
  const { provider, calls } = server(
    empty(),
    installed(),
    new Response(""),
    empty(),
  );
  await expect(provider.remove(model, "wrong", signal)).rejects.toThrow(
    /approval/,
  );
  expect(calls).toHaveLength(0);
  await provider.remove(model, model.digest, signal);
  expect(calls[2]).toMatch(/api\/delete$/);
});
it("prevents replacement if a tag appeared while checking the registry", async () => {
  const { provider, calls } = server(
    empty(),
    new Response(manifest),
    installed(),
  );
  await expect(
    provider.install(model, requiredDisk(model), true, signal, quiet),
  ).rejects.toThrow(/changed/);
  expect(calls).toHaveLength(3);
});
it("checks explicit replacement consent against the installed digest", async () => {
  const old = () =>
    Response.json({ models: [{ ...model, digest: "a".repeat(64) }] });
  const { provider } = server(
    old(),
    old(),
    new Response(manifest),
    old(),
    ok(),
    installed(),
  );
  await expect(
    provider.install(model, requiredDisk(model), true, signal, quiet),
  ).rejects.toThrow(/replacement/);
  await provider.install(
    model,
    requiredDisk(model),
    true,
    signal,
    quiet,
    "a".repeat(64),
  );
});
