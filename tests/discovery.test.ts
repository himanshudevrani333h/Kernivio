import { it, expect, vi } from "vitest";
import {
  Ollama,
  discoverRuntime,
  inventoryOf,
  registry,
  embeddingModel,
  visionModel,
  parseCheckpoint,
  runPreflight,
  setupProgress,
  type OnboardingState,
  type SetupStore,
} from "../packages/inference-core/src/index";
const signal = new AbortController().signal;
const hints = async () => ({
  executable: "private/executable",
  models: "private/models",
});
const model = registry[0]!;
const mock = (payload: Record<string, unknown>) =>
  new Ollama(async (url, init) => {
    expect(url).toMatch(
      /^http:\/\/127\.0\.0\.1:11434\/api\/(version|tags|ps)$/,
    );
    expect(init?.redirect).toBe("error");
    expect(init?.body).toBeUndefined();
    return Response.json(payload[String(url).split("/").pop()!]);
  });
it("only retains exact local revisions and running matches, without external metadata", async () => {
  const provider = mock({
    version: { version: "0.40.25" },
    tags: {
      models: [
        model,
        { ...registry[1], remote_host: "private" },
        { name: "secret", digest: "opaque" },
        embeddingModel,
        visionModel,
      ],
    },
    ps: { models: [model, registry[1]] },
  });
  const state = await discoverRuntime(
    (s) => provider.inspect(s),
    signal,
    hints,
  );
  expect(state.status).toBe("online");
  if (state.status !== "online") throw Error();
  expect(inventoryOf(state).installed).toEqual([
    model,
    embeddingModel,
    visionModel,
  ]);
  expect(state.running).toEqual([model.digest]);
  expect(state.rejected).toBe(2);
  expect(state.ownership).toBe("unknown");
  expect(JSON.stringify(state)).not.toMatch(/secret|private|opaque/);
});
it("rejects ambiguous tags and mismatched loaded digests", async () => {
  const state = await discoverRuntime(
    async () => ({
      version: "0.1.0",
      installed: [model, { ...model, digest: "wrong" }],
      running: [model],
    }),
    signal,
    hints,
  );
  expect(state).toMatchObject({ installed: [], running: [], rejected: 2 });
});
it.each([
  [{ version: { version: "other" } }],
  [{ version: { version: "0.1.2" }, tags: { models: "secret" } }],
  [{ version: { version: "0.1.2" }, tags: { models: [] }, ps: {} }],
])("classifies malformed responses as incompatible", async (payload) => {
  const provider = mock(payload);
  expect(
    (await discoverRuntime((s) => provider.inspect(s), signal, hints)).status,
  ).toBe("incompatible");
});
it("distinguishes closed ports, timeouts and cancellation from an empty inventory", async () => {
  for (const [error, expected] of [
    [
      new TypeError("failed", { cause: { code: "ECONNREFUSED" } }),
      "unreachable",
    ],
    [new DOMException("timed out", "TimeoutError"), "unresponsive"],
  ] as const)
    expect(
      (
        await discoverRuntime(
          async () => {
            throw error;
          },
          signal,
          hints,
        )
      ).status,
    ).toBe(expected);
  const inspect = vi.fn();
  await expect(
    discoverRuntime(inspect, AbortSignal.abort(), hints),
  ).rejects.toThrow();
  expect(inspect).not.toHaveBeenCalled();
});
it("upgrades v1 on explicit discovery and clears stale inventory on the next run", async () => {
  let saved: OnboardingState | undefined;
  const store: SetupStore = {
    read: async () => saved,
    exclusive: (work) =>
      work(async (next) => {
        saved = parseCheckpoint(next);
      }),
  };
  const scan = async () => ({
    host: "local" as const,
    platform: "win32",
    architecture: "x64",
    cpu: null,
    threads: 4,
    gpus: null,
    unified: null,
    freeBytes: 2 ** 31,
    ramBytes: 2 ** 33,
    power: null,
    homeDiskFreeBytes: null,
  });
  const first = await runPreflight(store, signal, vi.fn(), scan);
  expect(first.version).toBe(1);
  const inspect = async () => ({
    version: "0.40.25",
    installed: [model],
    running: [],
  });
  const current = await runPreflight(store, signal, vi.fn(), scan, inspect);
  expect(current.version).toBe(2);
  expect(setupProgress(current).runtime).toMatchObject({
    status: "online",
    installed: [model.digest],
  });
  expect(setupProgress(current).steps[7]!.status).toBe("pending");
  const changed = await runPreflight(
    store,
    signal,
    vi.fn(),
    scan,
    async () => ({ ...(await inspect()), installed: [] }),
  );
  expect(setupProgress(changed).runtime).toMatchObject({ installed: [] });
  expect(() =>
    parseCheckpoint({
      ...changed,
      runtime: { status: "online", installed: ["unknown"] },
    }),
  ).toThrow();
  const controller = new AbortController();
  const stopped = await runPreflight(
    store,
    controller.signal,
    (e) => {
      if (e.type === "runtime_detection") controller.abort();
    },
    scan,
    inspect,
  );
  expect(setupProgress(stopped).steps[2]!.status).toBe("cancelled");
  expect(setupProgress(stopped).runtime).toBeUndefined();
});
