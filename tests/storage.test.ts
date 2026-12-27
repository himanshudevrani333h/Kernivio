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
  ManagedRuntime,
  Ollama,
  registry,
  supported,
  planStorage,
  createStorage,
  validateLocalPath,
  archiveBytes,
  archivePath,
  runtimePath,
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
it("only budgets missing runtime stages on retry and recalculates after a storage change", async () => {
  const base = await fixture();
  const paths = defaults(base);
  await createStorage(paths);
  const requested = 256;
  const headroom = reserveBytes + 256 * MiB + requested;
  const budget = async (destinations = paths) => {
    const { source, volumes } = await planStorage(destinations, requested);
    return [source, volumes[0]!.required];
  };
  expect(await budget()).toEqual([
    "download",
    headroom + archiveBytes + unpackedBytes,
  ]);
  // Presence determines the intended action. The installer must still check the hashes.
  await writeFile(archivePath(paths), "unverified");
  expect(await budget()).toEqual(["cache", headroom + unpackedBytes]);
  const elsewhere = defaults(join(base, "other"));
  expect(await budget({ ...paths, downloads: elsewhere.downloads })).toEqual([
    "download",
    headroom + archiveBytes + unpackedBytes,
  ]);
  await mkdir(runtimePath(paths));
  expect(await budget()).toEqual(["installed", headroom]);
  expect(await budget({ ...paths, runtime: elsewhere.runtime })).toEqual([
    "cache",
    headroom + unpackedBytes,
  ]);
});
it("never changes an approved reuse into a download when runtime files disappear", async () => {
  const folder = await fixture();
  const paths = defaults(folder);
  const runtime = new ManagedRuntime(new Ollama());
  for (const source of ["installed", "cache"] as const) {
    await expect(
      runtime.install(
        { paths, model: registry[0]!, source, approved: true },
        new AbortController().signal,
        () => {
          throw Error("Unexpected transfer");
        },
      ),
    ).rejects.toThrow(
      supported ? /Runtime files changed/ : /supported machine/,
    );
  }
  expect(await readdir(folder)).toEqual([]);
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
