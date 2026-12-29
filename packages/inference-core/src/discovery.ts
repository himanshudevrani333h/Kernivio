import { lstat } from "node:fs/promises";
import { delimiter, isAbsolute, join, normalize } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import {
  registry,
  embeddingModel,
  visionModel,
  InferenceError,
  type Inventory,
} from "./registry.js";

export const catalog = Object.freeze([
  ...registry,
  embeddingModel,
  visionModel,
]);
export const revision = z
  .string()
  .refine((id) => catalog.some((model) => model.digest === id));
const versions = z
  .string()
  .regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-.][0-9a-zA-Z.-]{1,24})?$/);
const evidence = {
  executableHint: z.boolean(),
  modelDirectoryHint: z.boolean(),
  ownership: z.literal("unknown"),
};
const ids = z
  .array(revision)
  .max(catalog.length)
  .refine((x) => new Set(x).size === x.length);
export const runtimeSnapshot = z.discriminatedUnion("status", [
  z
    .strictObject({
      ...evidence,
      status: z.literal("online"),
      version: versions,
      installed: ids,
      running: ids,
      rejected: z.number().int().nonnegative(),
    })
    .refine((s) => s.running.every((id) => s.installed.includes(id))),
  z.strictObject({
    ...evidence,
    status: z.enum(["unreachable", "unresponsive", "incompatible"]),
  }),
]);
export type RuntimeSnapshot = z.infer<typeof runtimeSnapshot>;
export type Online = Extract<RuntimeSnapshot, { status: "online" }>;

export function inventoryOf(s: Online): Inventory {
  const matching = (digests: string[]) =>
    catalog.filter((model) => digests.includes(model.digest));
  return {
    version: s.version,
    installed: matching(s.installed),
    running: matching(s.running),
  };
}

function localPath(path: string) {
  return (
    isAbsolute(path) &&
    !/^[\\/]{2}/.test(path) &&
    !path.includes("\0") &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path))
  );
}

// User PATH and environment are hints only. Never execute a candidate or
// assume a separately started service inherited the editor's environment.
export async function installationHints(signal: AbortSignal) {
  const directories = (process.env.PATH ?? "").split(delimiter).slice(0, 64);
  if (process.platform === "win32" && process.env.LOCALAPPDATA)
    directories.unshift(join(process.env.LOCALAPPDATA, "Programs", "Ollama"));
  if (process.platform === "darwin")
    directories.unshift(
      "/Applications/Ollama.app/Contents/Resources",
      join(homedir(), "Applications", "Ollama.app", "Contents", "Resources"),
      "/opt/homebrew/bin",
    );
  if (process.platform !== "win32")
    directories.push(
      "/usr/local/bin",
      "/usr/bin",
      join(homedir(), ".local", "bin"),
    );
  let executable: string | undefined;
  for (const dir of new Set(directories.filter(localPath))) {
    signal.throwIfAborted();
    const file = join(
      dir,
      process.platform === "win32" ? "ollama.exe" : "ollama",
    );
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) {
      executable = file;
      break;
    }
  }
  const models = process.env.OLLAMA_MODELS;
  return {
    executable,
    models: models && localPath(models) ? normalize(models) : undefined,
  };
}

export type Inspect = (signal: AbortSignal) => Promise<Inventory>;
export async function discoverRuntime(
  inspect: Inspect,
  signal: AbortSignal,
  hints = installationHints,
): Promise<RuntimeSnapshot> {
  signal.throwIfAborted();
  const found = await hints(signal);
  const base = {
    ownership: "unknown" as const,
    executableHint: !!found.executable,
    modelDirectoryHint: !!found.models,
  };
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(12000);
  try {
    const inventory = await inspect(AbortSignal.any([signal, deadline]));
    signal.throwIfAborted();
    const version = versions.parse(inventory.version);
    const exact = (entries: Inventory["installed"]) =>
      catalog
        .filter((model) => {
          const tagged = entries.filter((item) => item.name === model.name);
          return tagged.length === 1 && tagged[0]!.digest === model.digest;
        })
        .map((m) => m.digest);
    const installed = exact(inventory.installed);
    return runtimeSnapshot.parse({
      ...base,
      status: "online",
      version,
      installed,
      running: exact(inventory.running).filter((id) => installed.includes(id)),
      rejected: inventory.installed.length - installed.length,
    });
  } catch (error) {
    signal.throwIfAborted();
    const cause = (error as { cause?: NodeJS.ErrnoException })?.cause;
    const status =
      deadline.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
        ? "unresponsive"
        : cause?.code === "ECONNREFUSED" || cause?.code === "ENETUNREACH"
          ? "unreachable"
          : error instanceof SyntaxError ||
              error instanceof z.ZodError ||
              error instanceof InferenceError ||
              cause?.message?.includes("redirect")
            ? "incompatible"
            : "unresponsive";
    return { ...base, status };
  }
}
