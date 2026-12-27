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
