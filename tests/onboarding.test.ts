import { expect, it, onTestFinished, vi } from "vitest";
import {
  mkdtemp,
  symlink,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Capability } from "../packages/hardware-profiler/src/index";
import {
  MiB,
  registry,
  estimatedBytes,
  assessMemory,
  parseCheckpoint,
  runPreflight,
  setupProgress,
  setupStore,
  SetupBusy,
  type SetupEvent,
  type OnboardingState,
} from "../packages/inference-core/src/index";

const hardware: Capability = {
  host: "local",
  platform: "win32",
  architecture: "x64",
  cpu: null,
  threads: 4,
  gpus: null,
  power: null,
  unified: null,
  ramBytes: 8192 * MiB,
  freeBytes: 4096 * MiB,
  homeDiskFreeBytes: null,
};
const scan = async () => hardware;

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "kernivio setup "));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: setupStore(dir), file: join(dir, "checkpoint.json") };
}

it("starts empty, persists each verified phase and never promotes a RAM estimate to readiness", async () => {
  const { store, dir, file } = await fixture();
  expect(await store.read()).toBeUndefined();
  const empty = setupProgress();
  expect(empty.steps).toHaveLength(8);
  expect(empty.steps.every((step) => step.status === "pending")).toBe(true);
  const events: SetupEvent[] = [];
  const result = await runPreflight(
    store,
    new AbortController().signal,
    (e) => events.push(e),
    scan,
  );
  expect(events.map((e) => e.type)).toEqual([
    "hardware_scanning",
    "hardware_assessment",
    "memory_checked",
  ]);
  expect(events.map((e) => e.progress.percent)).toEqual([0, 12.5, 12.5]);
  expect(events[0]!.progress.steps[0]!.status).toEqual("in progress");
  expect(events[1]!.progress.steps[1]!.status).toEqual("in progress");
  expect(events.every((e) => e.operationId === result.operationId)).toBe(true);
  const restored = await setupStore(dir).read();
  expect(restored).toEqual(result);
  expect(await readdir(dir)).toEqual(["checkpoint.json"]);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(result);
  expect(setupProgress(restored).steps.map((s) => s.status)).toEqual([
    "completed",
    "action required",
    ...Array(6).fill("pending"),
  ]);
  expect(setupProgress(restored).assessment?.result).toBe("candidate");
});

it("uses full context, overhead and reserve and never double-counts GPU memory", () => {
  const small = registry[0]!;
  const min = estimatedBytes(small, small.context) + 384 * MiB;
  const gpu = {
    name: "GPU",
    driver: null,
    dedicatedBytes: 8192 * MiB,
    sharedBytes: 4096 * MiB,
    backendHint: "NVIDIA driver" as const,
  };
  expect(assessMemory({ ...hardware, freeBytes: min })).toEqual({
    minimumBytes: min,
    result: "candidate",
  });
  expect(
    assessMemory({ ...hardware, freeBytes: min - 1, gpus: [gpu] }).result,
  ).toBe("pressure");
  expect(
    assessMemory({
      ...hardware,
      freeBytes: min - 1,
      unified: true,
      gpus: [{ ...gpu, dedicatedBytes: null }],
    }).result,
  ).toBe("pressure");
  expect(
    assessMemory({ ...hardware, ramBytes: min - 1, freeBytes: 0 }).result,
  ).toBe("limited");
  expect(assessMemory({ ...hardware, freeBytes: null }).result).toBe("unknown");
  expect(assessMemory({ ...hardware, ramBytes: null }).result).toBe("unknown");
});

it("fails closed on a remote, malformed or failed scan and saves no raw diagnostic", async () => {
  const { store, file } = await fixture();
  for (const probe of [
    async () => ({ ...hardware, host: "remote" as const }),
    async () => ({ ...hardware, freeBytes: -5 }),
    async () => {
      throw new Error("private diagnostic");
    },
  ]) {
    const state = await runPreflight(
      store,
      new AbortController().signal,
      vi.fn(),
      probe,
    );
    expect(state.phase).toBe("failed");
    expect(setupProgress(state).steps[0]!.status).toBe("failed");
    expect(await readFile(file, "utf8")).not.toContain("private diagnostic");
  }
  expect(
    (await runPreflight(store, new AbortController().signal, vi.fn(), scan))
      .phase,
  ).toBe("memory_checked");
});

it.each(["before", "during", "after"] as const)(
  "honors cancellation %s the probe",
  async (when) => {
    const { store } = await fixture();
    const controller = new AbortController();
    const probe = vi.fn(async () => {
      if (when === "during") controller.abort();
      return hardware;
    });
    if (when === "before") controller.abort();
    const state = await runPreflight(
      store,
      controller.signal,
      (e) => {
        if (when === "after" && e.type === "hardware_assessment")
          controller.abort();
      },
      probe,
    );
    expect(state.phase).toBe("cancelled");
    expect(probe).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    expect(state).toEqual(await store.read());
    expect(setupProgress(state).steps[when === "after" ? 1 : 0]!.status).toBe(
      "cancelled",
    );
    expect(setupProgress(state).assessment).toBeUndefined();
  },
);

it.each(["hardware_scanning", "hardware_assessment"])(
  "restores interrupted %s as paused and repeats volatile checks",
  async (phase) => {
    const { store, dir } = await fixture();
    await expect(
      runPreflight(
        store,
        new AbortController().signal,
        (e) => {
          if (e.type === phase) throw new Error("interrupted");
        },
        scan,
      ),
    ).rejects.toThrow("interrupted");
    const reopened = setupStore(dir);
    const saved = await reopened.read();
    expect(saved?.phase).toBe(phase);
    expect(
      setupProgress(saved).steps.some((step) => step.status === "paused"),
    ).toBe(true);
    const low = vi.fn(async () => ({ ...hardware, freeBytes: 0 }));
    const fresh = await runPreflight(
      reopened,
      new AbortController().signal,
      vi.fn(),
      low,
    );
    expect(fresh.operationId).not.toEqual(saved?.operationId);
    expect(low).toHaveBeenCalledOnce();
    expect(setupProgress(fresh).assessment?.result).toBe("pressure");
  },
);

it("excludes simultaneous runs from independent handles and a live peer process", async () => {
  const { dir, store } = await fixture();
  const controller = new AbortController();
  const probe = vi.fn(scan);
  await store.exclusive(async () => {
    await expect(
      runPreflight(setupStore(dir), controller.signal, vi.fn(), probe),
    ).rejects.toBeInstanceOf(SetupBusy);
  });
  await mkdir(join(dir, "writer-" + process.ppid));
  await expect(
    runPreflight(store, controller.signal, vi.fn(), probe),
  ).rejects.toBeInstanceOf(SetupBusy);
  expect(probe).not.toHaveBeenCalled();
  expect(await store.read()).toBeUndefined();
});

it("rejects forged readiness, missing evidence, unknown versions and oversized checkpoints without overwriting", async () => {
  const { file, store } = await fixture();
  const signal = new AbortController().signal;
  const good: OnboardingState = await runPreflight(
    store,
    signal,
    vi.fn(),
    scan,
  );
  for (const bad of [
    { ...good, phase: "ready" },
    { ...good, version: 2 },
    { ...good, approved: true },
    { ...good, hardware: undefined },
    { ...good, hardware: { ...hardware, host: "remote" } },
    { ...good, phase: "hardware_scanning" },
    { ...good, operationId: "invalid" },
  ])
    expect(() => parseCheckpoint(bad)).toThrow("Invalid setup checkpoint");
  const probe = vi.fn(scan);
  for (const data of [
    "{",
    JSON.stringify({ ...good, version: 2 }),
    " ".repeat(65537),
  ]) {
    await writeFile(file, data);
    await expect(runPreflight(store, signal, vi.fn(), probe)).rejects.toThrow(
      "Cannot read",
    );
    expect(await readFile(file, "utf8")).toBe(data);
  }
  expect(probe).not.toHaveBeenCalled();
});

it("does not announce progress or probe hardware after a checkpoint write failure", async () => {
  const probe = vi.fn(scan);
  const report = vi.fn();
  await expect(
    runPreflight(
      {
        read: async () => undefined,
        exclusive: (work) =>
          work(async () => {
            throw new Error("write failed");
          }),
      },
      new AbortController().signal,
      report,
      probe,
    ),
  ).rejects.toThrow("write failed");
  expect(report).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
});

it("will not follow a redirected setup directory or use a workspace-relative location", async () => {
  const { dir, file } = await fixture();
  expect(() => setupStore("relative")).toThrow("local setup directory");
  expect(() => setupStore("//server/share")).toThrow("local setup directory");
  const redirected = join(dir, "redirect");
  const destination = join(dir, "elsewhere");
  await mkdir(destination);
  await symlink(
    destination,
    redirected,
    process.platform === "win32" ? "junction" : "dir",
  );
  const probe = vi.fn(scan);
  await expect(
    runPreflight(
      setupStore(redirected),
      new AbortController().signal,
      vi.fn(),
      probe,
    ),
  ).rejects.toThrow("Invalid setup directory");
  expect(probe).not.toHaveBeenCalled();
  expect(await readdir(destination)).toEqual([]);
  await mkdir(file);
  await expect(setupStore(dir).read()).rejects.toThrow("Cannot read");
});

it("rechecks a completed screen against current memory instead of reusing a stale fit", async () => {
  const { store } = await fixture();
  const signal = new AbortController().signal;
  const first = await runPreflight(store, signal, vi.fn(), scan);
  const second = await runPreflight(store, signal, vi.fn(), async () => ({
    ...hardware,
    freeBytes: null,
  }));
  expect(setupProgress(first).assessment?.result).toBe("candidate");
  expect(setupProgress(await store.read()).assessment?.result).toBe("unknown");
  expect(first.operationId).not.toEqual(second.operationId);
});

it("keeps live memory diagnostics out of legacy checkpoints", async () => {
  const { store, file } = await fixture();
  const { assessHostMemory } =
    await import("../packages/hardware-profiler/src/memory");
  const memory = assessHostMemory("win32", 8192 * MiB, 4096 * MiB);
  const details = {
    memory,
    sampledAt: Date.now(),
    release: "fixture",
    machine: null,
    physicalCores: null,
    vendor: null,
    instructions: null,
    swapFreeBytes: null,
    cpuUtilization: null,
    emulated: null,
  };
  const result = await runPreflight(
    store,
    new AbortController().signal,
    vi.fn(),
    async () => ({ ...hardware, details }),
  );
  expect(
    JSON.parse(await readFile(file, "utf8")).hardware.details,
  ).not.toHaveProperty("memory");
  expect(result).toMatchObject({ hardware: { details: { memory } } });
  expect(await store.read()).toMatchObject({
    hardware: { freeBytes: 4096 * MiB },
  });
});
