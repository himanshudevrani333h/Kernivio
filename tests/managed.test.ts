import { it, expect, vi, onTestFinished } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ManagedRuntime,
  verifiedDescriptors,
  registry,
  defaults,
  downloadRuntime,
  archiveBytes,
  Ollama,
  provisionSetup,
  parseCheckpoint,
  setupProgress,
  type OnboardingState,
  type SetupStore,
} from "../packages/inference-core/src/index";
import { randomUUID } from "node:crypto";
const model = registry[0]!;
const source = readFileSync(
  new URL("./fixtures/ollama.manifest", import.meta.url),
);
const signal = new AbortController().signal;
const pinned = JSON.parse(source.toString());
const reference = {
  mediaType: "application/vnd.docker.distribution.manifest.v2+json",
  digest: "sha256:" + model.digest,
  size: source.length,
};
const wrapped = (changes = {}, ref = reference) =>
  Buffer.from(
    JSON.stringify({ ...pinned, layers: [...pinned.layers, ref], ...changes }),
  );
async function temp() {
  const folder = await mkdtemp(join(tmpdir(), "kernivio-managed-test-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
it("requires the exact registry manifest, including when Ollama stores its source as a blob", () => {
  const direct = verifiedDescriptors(source, model.digest);
  expect(verifiedDescriptors(wrapped(), model.digest, source)).toEqual(direct);
  expect(() => verifiedDescriptors(wrapped(), model.digest)).toThrow();
  expect(() =>
    verifiedDescriptors(
      wrapped({ config: { ...pinned.config, size: 1 } }),
      model.digest,
      source,
    ),
  ).toThrow();
  expect(() =>
    verifiedDescriptors(wrapped({ extra: true }), model.digest, source),
  ).toThrow();
  expect(() =>
    verifiedDescriptors(
      wrapped({}, { ...reference, size: 2 }),
      model.digest,
      source,
    ),
  ).toThrow();
  expect(() =>
    verifiedDescriptors(wrapped(), model.digest, Buffer.from("{}")),
  ).toThrow();
});
it("blocks unapproved installation without writes or requests", async () => {
  const folder = await temp(),
    request = vi.fn();
  const runtime = new ManagedRuntime(new Ollama(request));
  await expect(
    runtime.install(
      { paths: defaults(folder), model, source: "download", approved: false },
      signal,
      vi.fn(),
    ),
  ).rejects.toThrow();
  expect(await readdir(folder)).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});
it("rejects unknown redirects, wrong lengths and partial archives", async () => {
  const folder = await temp();
  for (const response of [
    new Response(null, {
      status: 302,
      headers: { location: "https://unapproved.invalid/archive" },
    }),
    new Response("abc", { headers: { "content-length": "3" } }),
  ]) {
    await expect(
      downloadRuntime(
        join(folder, "test"),
        signal,
        vi.fn(),
        async () => response,
      ),
    ).rejects.toThrow();
  }
  expect(await readdir(folder)).toHaveLength(0);
  await expect(
    downloadRuntime(
      join(folder, "test"),
      signal,
      vi.fn(),
      async () =>
        new Response("abc", {
          headers: { "content-length": String(archiveBytes) },
        }),
    ),
  ).rejects.toThrow(/Incomplete/);
});
it("persists an interrupted approved operation without storing authorization or granting readiness", async () => {
  const id = randomUUID();
  let saved: OnboardingState = parseCheckpoint({
    version: 2,
    phase: "discovered",
    operationId: id,
    updatedAt: 0,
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
    runtime: {
      status: "unreachable",
      ownership: "unknown",
      executableHint: false,
      modelDirectoryHint: false,
    },
  });
  const store: SetupStore = {
    read: async () => saved,
    exclusive: (work) =>
      work(async (value) => {
        saved = parseCheckpoint(value);
      }),
  };
  const manager = new ManagedRuntime(new Ollama());
  const controller = new AbortController();
  vi.spyOn(manager, "install").mockImplementation(
    async (_request, s, report) => {
      report("runtime", "testing");
      report("models", "testing", {
        name: model.name,
        completed: 10,
        total: model.bytes,
        bytesPerSecond: null,
        remainingSeconds: null,
      });
      controller.abort();
      s.throwIfAborted();
    },
  );
  await expect(
    provisionSetup(
      store,
      manager,
      id,
      { model, approved: true, source: "cache", paths: defaults(await temp()) },
      controller.signal,
      vi.fn(),
      vi.fn(),
    ),
  ).rejects.toThrow();
  expect(saved).toMatchObject({
    phase: "provisioning",
    status: "cancelled",
    stage: "models",
    bytes: 10,
  });
  expect(saved).not.toHaveProperty("approved");
  expect(setupProgress(saved).steps[7]!.status).toBe("pending");
});
