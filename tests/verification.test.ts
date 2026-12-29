import { it, expect, vi } from "vitest";
import {
  verifyRoles,
  verifySetup,
  setupProgress,
  registry,
  embeddingModel,
  visionModel,
  type Online,
  type Ollama,
  type OnboardingState,
  type SetupStore,
  parseCheckpoint,
} from "../packages/inference-core/src/index";
import { randomUUID } from "node:crypto";
const model = registry[0]!,
  models = [model, embeddingModel, visionModel];
const expected: Online = {
  status: "online",
  version: "0.40.25",
  installed: models.map((m) => m.digest),
  running: [],
  rejected: 0,
  ownership: "unknown",
  executableHint: false,
  modelDirectoryHint: false,
};
const signal = new AbortController().signal;
const ample = () => ({ total: 2 ** 33, free: 2 ** 32 });
const fixture = () => ({
  inspect: vi.fn(async () => ({
    version: expected.version,
    installed: models,
    running: [],
  })),
  chat: vi.fn(
    async (
      _m: unknown,
      _input: unknown,
      s: AbortSignal,
      emit: (chunk: string) => void,
    ) => {
      emit("READY");
      s.throwIfAborted();
      return { truncated: false };
    },
  ),
  infill: vi.fn(async () => "a + b"),
  embed: vi.fn(async () => [Array(384).fill(0.25) as number[]]),
  describeImage: vi.fn(async () => "A red circle"),
});
it("requires synthetic chat, real stream cancellation and a valid independent insertion", async () => {
  const client = fixture();
  const { proof } = await verifyRoles(client, expected, model, signal, {
    memory: ample,
  });
  expect(proof).toMatchObject({
    chat: true,
    autocomplete: true,
    agent: false,
    vision: false,
    embeddings: false,
  });
  expect(client.chat).toHaveBeenCalledTimes(2);
  expect(client.embed).not.toHaveBeenCalled();
  expect(client.describeImage).not.toHaveBeenCalled();
  expect(JSON.stringify(proof)).not.toContain("READY");
});
it("gates optional features independently", async () => {
  const client = fixture();
  client.infill.mockResolvedValue("wrong");
  const { proof } = await verifyRoles(client, expected, model, signal, {
    memory: ample,
    agent: async () => false,
    optional: true,
    image: Buffer.alloc(1),
  });
  expect(proof).toMatchObject({
    chat: true,
    autocomplete: false,
    agent: false,
    vision: true,
    embeddings: true,
  });
  client.embed.mockResolvedValue([[0]]);
  client.describeImage.mockResolvedValue("unknown");
  expect(
    (
      await verifyRoles(client, expected, model, signal, {
        memory: ample,
        optional: true,
        image: Buffer.alloc(1),
      })
    ).proof,
  ).toMatchObject({ vision: false, embeddings: false });
});
it("rejects meaningless streams and clients which ignore cancellation", async () => {
  const client = fixture();
  for (const answer of ["", "unrelated", "READY"]) {
    client.chat.mockImplementation(async (_m, _i, _s, emit) => {
      emit(answer);
      return { truncated: false };
    });
    expect(
      (await verifyRoles(client, expected, model, signal, { memory: ample }))
        .proof.chat,
    ).toBe(false);
  }
});
it("blocks under pressure, interrupted work and changed inventory", async () => {
  const client = fixture();
  await expect(
    verifyRoles(client, expected, model, signal, {
      memory: () => ({ total: 2 ** 33, free: 0 }),
    }),
  ).rejects.toMatchObject({ reason: "pressure" });
  await expect(
    verifyRoles(client, expected, model, AbortSignal.abort(), {
      memory: ample,
    }),
  ).rejects.toThrow();
  expect(client.chat).not.toHaveBeenCalled();
  client.inspect
    .mockResolvedValueOnce({
      version: expected.version,
      installed: models,
      running: [],
    })
    .mockResolvedValueOnce({
      version: expected.version,
      installed: [],
      running: [],
    });
  await expect(
    verifyRoles(client, expected, model, signal, { memory: ample }),
  ).rejects.toMatchObject({ reason: "changed" });
});
it("persists the verification outcome only after fresh inventory and rejects replay", async () => {
  const id = randomUUID();
  let saved: OnboardingState = parseCheckpoint({
    phase: "discovered",
    runtime: expected,
    version: 2,
    updatedAt: 0,
    operationId: id,
    hardware: {
      host: "local",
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
    },
  });
  const store: SetupStore = {
    read: async () => saved,
    exclusive: (work) =>
      work(async (s) => {
        saved = s;
      }),
  };
  const client = fixture() as unknown as Ollama;
  const run = () =>
    verifySetup(store, client, id, model.digest, signal, vi.fn(), {
      memory: ample,
    });
  const state = await run();
  expect(state.phase).toBe("evaluated");
  expect(setupProgress(state).percent).toBe(100);
  expect(
    setupProgress(state)
      .steps.filter((step) => step.status === "skipped")
      .every((step) => step.reason),
  ).toBe(true);
  await expect(run()).rejects.toMatchObject({ reason: "changed" });
  expect(() =>
    parseCheckpoint({ ...state, choice: registry[1]!.digest }),
  ).toThrow();
});
