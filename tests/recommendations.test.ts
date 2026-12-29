import { expect, it } from "vitest";
import {
  recommend,
  registry,
  requiredDisk,
  MiB,
} from "../packages/inference-core/src/index";
import type { Capability } from "../packages/hardware-profiler/src/index";
const h: Capability = {
  host: "local",
  platform: "win32",
  architecture: "x64",
  cpu: null,
  threads: 4,
  ramBytes: 8192 * MiB,
  freeBytes: 4096 * MiB,
  gpus: null,
  power: null,
  unified: null,
  homeDiskFreeBytes: 0,
};
const empty = { version: "0.40.25", installed: [], running: [] };
const small = registry[0]!,
  big = registry[1]!;
it("separates a provisional fit from actual destination admission", () => {
  expect(recommend(h, empty)[0]).toMatchObject({
    storageChecked: false,
    installed: false,
    confidence: "estimated",
  });
  expect(recommend(h, empty, {}, requiredDisk(small))).toHaveLength(1);
  expect(recommend(h, empty, {}, requiredDisk(small) - 1)).toHaveLength(0);
  expect(recommend(h, empty, { profile: "fast" })[0]?.route.model).toBe(small);
  expect(recommend(h, empty, { profile: "advanced" })[0]?.route.model).toBe(
    big,
  );
});
it("excludes unknown, unsupported, remote and overloaded hardware", () => {
  for (const patch of [
    { freeBytes: null },
    { ramBytes: null },
    { architecture: "ia32" },
    { platform: "other" },
    { host: "remote" as const },
    { freeBytes: 20 * MiB },
  ])
    expect(recommend({ ...h, ...patch }, empty)).toEqual([]);
});
it("does not recommend replacing a conflict or downloading an existing revision", () => {
  const result = recommend(
    h,
    { ...empty, installed: [small, { ...big, digest: "blocked-remote" }] },
    {},
    0,
  );
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    installed: true,
    storageChecked: true,
    downloadBytes: 0,
  });
  expect(
    recommend(
      h,
      { ...empty, installed: [small, small] },
      { pin: small.digest },
    ),
  ).toEqual([]);
});

it("traces cold and resident model budgets on a simulated unified Mac", async () => {
  const { routes, estimatedBytes } =
    await import("../packages/inference-core/src/index");
  const mac = {
    ...h,
    platform: "darwin",
    architecture: "arm64",
    unified: true,
    ramBytes: 16384 * MiB,
    freeBytes: 1024 * MiB,
    homeDiskFreeBytes: 8192 * MiB,
  };
  const cold = { ...empty, installed: [small] };
  const choices = routes(mac, cold);
  expect(choices.map((c) => Math.ceil(c.estimate / MiB))).toEqual([
    788, 1381, 4963,
  ]);
  expect(choices.map((c) => c.reason)).toEqual([
    "Insufficient free memory.",
    "Insufficient free memory.",
    "Insufficient free memory.",
  ]);
  expect(recommend(mac, cold, {}, undefined, "agent")).toEqual([]);
  const threshold = estimatedBytes(small, 2048) + 256 * MiB;
  for (const delta of [-1, 0]) {
    const machine = { ...mac, freeBytes: threshold + delta };
    expect(routes(machine, cold).find((c) => c.model === small)?.reason).toBe(
      delta ? "Insufficient free memory." : null,
    );
  }
  expect(
    recommend(mac, { ...cold, running: [small] }, {}, undefined, "agent"),
  ).toHaveLength(1);
  const ample = { ...mac, freeBytes: 6144 * MiB };
  expect(recommend(ample, cold, {}, undefined, "agent")).toHaveLength(3);
  expect(
    recommend(ample, cold, { profile: "advanced" }, undefined, "agent").some(
      (c) => c.installed,
    ),
  ).toBe(false);
});

it("considers a pinned 7B revision without granting it Agent permissions", () => {
  const mac = {
    ...h,
    platform: "darwin",
    architecture: "arm64",
    unified: true,
    ramBytes: 16384 * MiB,
    freeBytes: 8192 * MiB,
  };
  const candidates = recommend(
    mac,
    { ...empty, version: "other" },
    {},
    8192 * MiB,
    "agent",
  );
  const candidate = candidates.find(
    (c) => c.route.model.name === "qwen2.5-coder:7b",
  );
  expect(candidate).toMatchObject({
    verified: false,
    sampled: false,
    downloadBytes: 4683087561,
  });
  expect(
    recommend(mac, empty, {}, 4096 * MiB, "agent").some(
      (c) => c.route.model === registry[2],
    ),
  ).toBe(false);
});
