import { expect, it } from "vitest";
import { assessHostMemory } from "../packages/hardware-profiler/src/memory";
import {
  admissionBytes,
  registry,
  MiB,
} from "../packages/inference-core/src/registry";
const total = 16384 * MiB;
const vm = (
  page: number,
) => `Mach Virtual Memory Statistics: (page size of ${page} bytes)
Pages free: ${(256 * MiB) / page}.
Pages inactive: ${(4096 * MiB) / page}.
Pages speculative: 8192.
Pages purgeable: 50000.
Pages occupied by compressor: 9000.
File-backed pages: ${(6144 * MiB) / page}.`;
it.each([4096, 16384])(
  "uses the reported %i byte page size without stacking overlapping categories",
  (page) => {
    const result = assessHostMemory("darwin", total, 256 * MiB, vm(page), "1");
    expect(result.free).toBe(2304 * MiB);
    expect(result.reclaimable).toBe(2048 * MiB);
    expect(result.free).toBeGreaterThan(
      admissionBytes(registry[1]!, 2048, false, true),
    );
  },
);
it("withholds credit for pressure or unusable metrics", () => {
  for (const level of ["", "2", "5"])
    expect(assessHostMemory("darwin", total, 100, vm(4096), level).free).toBe(
      100,
    );
  expect(assessHostMemory("darwin", total, 100, vm(4096), "4").free).toBe(0);
  for (const raw of [
    "",
    vm(512),
    vm(4096).replace("1048576", "99999999999999999999"),
  ])
    expect(assessHostMemory("darwin", total, 100, raw, "1").free).toBe(100);
});
it("caps Linux MemAvailable by the process allowance and keeps swap separate", () => {
  const raw =
    "MemFree: 1 kB\nMemAvailable: 1024 kB\nSwapTotal: 512 kB\nSwapFree: 256 kB";
  expect(assessHostMemory("linux", total, 100, raw)).toMatchObject({
    free: MiB,
    swapUsed: 256 * 1024,
  });
  expect(assessHostMemory("linux", total, 100, raw, "", 0).free).toBe(0);
  expect(assessHostMemory("win32", total, 100, raw).free).toBe(100);
});
it("rejects invalid arithmetic and budgets resident KV only once", () => {
  const model = registry[0]!;
  for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => assessHostMemory("win32", total, value)).toThrow();
    expect(() => admissionBytes(model, value, false)).toThrow();
  }
  expect(admissionBytes(model, 2048, true)).toBe(344 * MiB);
});
