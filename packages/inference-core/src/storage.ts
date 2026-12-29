import { access, lstat, realpath, statfs, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, normalize, parse, join, sep, relative } from "node:path";
import { z } from "zod";
import { MiB } from "./registry.js";

export const locations = [
  "runtime",
  "models",
  "downloads",
  "cache",
  "indexes",
] as const;
export type Location = (typeof locations)[number];
const directory = z.string().min(1).max(2048);
export const storagePaths = z.strictObject({
  runtime: directory,
  models: directory,
  downloads: directory,
  cache: directory,
  indexes: directory,
});
export type StoragePaths = z.infer<typeof storagePaths>;
export class StorageError extends Error {}
export const reserveBytes = 512 * MiB;
export const archiveBytes = 1808745969;
export const unpackedBytes = 2443300046;
export const runtimeRelease = Object.freeze({
  version: "0.40.25",
  url: "https://github.com/ollama/ollama/releases/download/v0.40.25/ollama-windows-amd64.zip",
  sha: "200af8fb0c11526e1f35fff6302edd18908e571da77d30a228eeed49a73b0ec1",
  tree: "09d13a853c1f2eda98b201fb4ac952558b07b27f30b5965ea7ca3467ea345cb4",
});
const binName = "ollama-" + runtimeRelease.version;
export function archivePath(paths: StoragePaths) {
  return join(paths.downloads, binName + "-windows-amd64.zip");
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export function runtimePath(paths: StoragePaths) {
  return join(paths.runtime, binName);
}
export async function runtimeSource(paths: StoragePaths) {
  if (await exists(runtimePath(paths))) return "installed" as const;
  return (await exists(archivePath(paths)))
    ? ("cache" as const)
    : ("download" as const);
}

export function defaults(base: string): StoragePaths {
  return storagePaths.parse(
    Object.fromEntries(locations.map((k) => [k, join(base, "Kernivio", k)])),
  );
}
export function validateLocalPath(path: string) {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(path) ||
    path.split(/[\\/]/).some((part) => part === "." || part === "..") ||
    (process.platform === "win32" &&
      (!/^[a-z]:[\\/]/i.test(path) ||
        /[:*?"<>|]/.test(path.slice(2)) ||
        path
          .slice(3)
          .split(/[\\/]/)
          .some(
            (part) =>
              /[. ]$/.test(part) ||
              /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
          )))
  )
    throw new StorageError(
      "Choose a local absolute folder without redirection.",
    );
  return normalize(path);
}

export async function directoryInfo(input: string, allowMissing = false) {
  const path = validateLocalPath(input);
  let parent = parse(path).root;
  for (const part of path.slice(parent.length).split(sep).filter(Boolean)) {
    const current = join(parent, part);
    const info = await lstat(current).catch((e: NodeJS.ErrnoException) => {
      if (allowMissing && e.code === "ENOENT") return undefined;
      throw new StorageError("A storage folder is unavailable.");
    });
    if (!info) break;
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      relative(current, await realpath(current)) !== ""
    )
      throw new StorageError(
        "Select a real directory without links or junctions.",
      );
    parent = current;
  }
  await access(parent, constants.R_OK | constants.W_OK);
  const [stats, info] = await Promise.all([statfs(parent), lstat(parent)]);
  const free = stats.bavail * stats.bsize,
    total = stats.blocks * stats.bsize;
  if (
    !Number.isSafeInteger(free) ||
    free < 0 ||
    !Number.isSafeInteger(total) ||
    total < free
  )
    throw new StorageError("Storage capacity is unavailable.");
  return {
    path,
    parent,
    free,
    total,
    device: info.dev,
    filesystem: stats.type,
  };
}
export async function planStorage(raw: StoragePaths, modelBytes: number) {
  if (!Number.isSafeInteger(modelBytes) || modelBytes < 0)
    throw new StorageError("Invalid model size.");
  const paths = storagePaths.parse(raw);
  const groups = new Map<
    number,
    { free: number; required: number; folders: Location[] }
  >();
  const roots: string[] = [];
  for (const key of locations) {
    const { path, free, device } = await directoryInfo(paths[key], true);
    if (
      path === parse(path).root ||
      roots.some((root) =>
        [relative(root, path), relative(path, root)].some(
          (p) => !isAbsolute(p) && p !== ".." && !p.startsWith(".." + sep),
        ),
      )
    )
      throw new StorageError("Choose distinct storage directories.");
    roots.push(path);
    const group = groups.get(device) ?? {
      free,
      required: reserveBytes,
      folders: [] as Location[],
    };
    group.free = Math.min(free, group.free);
    group.folders.push(key);
    groups.set(device, group);
  }
  const volumes = Array.from(groups.values());
  // Check only validated locations. Presence saves staging space, never integrity checks.
  const source = await runtimeSource(paths);
  const sizes = {
    runtime: source === "installed" ? 0 : unpackedBytes,
    models: modelBytes + 256 * MiB,
    downloads: source === "download" ? archiveBytes : 0,
    cache: 0,
    indexes: 0,
  };
  for (const volume of volumes)
    for (const key of volume.folders) volume.required += sizes[key];
  return {
    paths,
    source,
    volumes,
    ready: volumes.every((v) => v.free >= v.required),
  };
}
export async function createStorage(paths: StoragePaths) {
  for (const key of locations) {
    const { parent, path } = await directoryInfo(paths[key], true);
    let current = parent;
    for (const segment of relative(parent, path).split(sep).filter(Boolean)) {
      current = join(current, segment);
      await mkdir(current, { mode: 0o700 });
      await directoryInfo(current);
    }
    await directoryInfo(path);
  }
}
