import { it, expect, onTestFinished } from "vitest";
import {
  mkdtemp,
  realpath,
  rm,
  symlink,
  mkdir,
  readdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaults,
  planStorage,
  createStorage,
  validateLocalPath,
  archiveBytes,
  unpackedBytes,
  reserveBytes,
  MiB,
} from "../packages/inference-core/src/index";
async function fixture() {
  const folder = await mkdtemp(
    join(await realpath(tmpdir()), "Kernivio test Ω "),
  );
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
it("accounts for staging, unpacking and model headroom once per volume before writes", async () => {
  const base = await fixture(),
    paths = defaults(base);
  const plan = await planStorage(paths, 256);
  expect(plan.volumes).toHaveLength(1);
  expect(plan.volumes[0]!.required).toBe(
    archiveBytes + unpackedBytes + reserveBytes + 256 * MiB + 256,
  );
  expect(await readdir(base)).toEqual([]);
  await createStorage(paths);
  expect((await readdir(join(base, "Kernivio"))).sort()).toEqual([
    "cache",
    "downloads",
    "indexes",
    "models",
    "runtime",
  ]);
  expect((await planStorage(paths, Number.MAX_SAFE_INTEGER)).ready).toBe(false);
});
it("rejects untrusted paths, overlaps and redirected parents", async () => {
  const base = await fixture(),
    paths = defaults(base);
  for (const path of [
    "./relative",
    "//share/path",
    base + "/../bad",
    base + "/x\0y",
  ])
    expect(() => validateLocalPath(path)).toThrow();
  await expect(
    planStorage({ ...paths, indexes: paths.models }, 1),
  ).rejects.toThrow();
  const target = join(base, "target");
  await mkdir(target);
  await symlink(
    target,
    join(base, "Kernivio"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(planStorage(paths, 1)).rejects.toThrow();
  await writeFile(join(target, "file"), "file");
  await expect(
    planStorage(defaults(join(target, "file")), 1),
  ).rejects.toThrow();
});
