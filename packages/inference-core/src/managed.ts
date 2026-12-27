import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createReadStream } from "node:fs";
import { lstat, readdir, mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { setupStore } from "./checkpoint.js";
import { discoverRuntime } from "./discovery.js";
import {
  archiveBytes,
  createStorage,
  directoryInfo,
  planStorage,
  type StoragePaths,
} from "./storage.js";
import { meter, type Transfer } from "./transfers.js";
import type { Ollama } from "./index.js";
import { registry, type Model } from "./registry.js";

export const runtimeRelease = Object.freeze({
  version: "0.40.25",
  url: "https://github.com/ollama/ollama/releases/download/v0.40.25/ollama-windows-amd64.zip",
  sha: "200af8fb0c11526e1f35fff6302edd18908e571da77d30a228eeed49a73b0ec1",
  tree: "09d13a853c1f2eda98b201fb4ac952558b07b27f30b5965ea7ca3467ea345cb4",
});
export class ManagedError extends Error {}
export const supported = process.platform === "win32" && process.arch === "x64";
const execute = promisify(execFile);
function system() {
  const root = process.env.SystemRoot;
  if (!supported || !root || !/^\w:\\windows$/i.test(root))
    throw new ManagedError("The Windows system tools could not be verified.");
  const path = join(root, "System32");
  return { path, env: { SystemRoot: root, windir: root, PATH: path } };
}
export async function hashFile(path: string, signal: AbortSignal) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1)
    throw new ManagedError("Expected a private file without links.");
  const hash = createHash("sha256");
  for await (const block of createReadStream(path, { signal }))
    hash.update(block);
  return hash.digest("hex");
}

const descriptor = z.strictObject({
  mediaType: z.string(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
});
const manifest = z.strictObject({
  schemaVersion: z.literal(2),
  mediaType: z.string(),
  config: descriptor,
  layers: z.array(descriptor).min(1).max(64),
});
const contentDigest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function verifiedDescriptors(
  local: Buffer,
  digest: string,
  source?: Buffer,
) {
  const stored = manifest.parse(JSON.parse(local.toString()));
  if (contentDigest(local) !== digest) {
    // Ollama may persist an additional reference to the source manifest.
    // Compare EVERY other field against the independently verified original.
    const original = stored.layers.pop();
    if (
      !source ||
      contentDigest(source) !== digest ||
      original?.digest !== "sha256:" + digest ||
      original.mediaType !==
        "application/vnd.docker.distribution.manifest.v2+json" ||
      original.size !== source.length ||
      !isDeepStrictEqual(stored, manifest.parse(JSON.parse(source.toString())))
    )
      throw new ManagedError(
        "The local model does not match the pinned manifest.",
      );
  }
  return [stored.config, ...stored.layers];
}
async function smallFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536)
    throw new ManagedError("Invalid model metadata.");
  return readFile(path);
}
export async function verifyStorage(
  root: string,
  model: Model,
  signal: AbortSignal,
) {
  const [name, tag] = model.name.split(":");
  const folder = join(
    root,
    "manifests",
    "registry.ollama.ai",
    "library",
    name!,
  );
  const blobs = join(root, "blobs");
  await directoryInfo(folder);
  await directoryInfo(blobs);
  const local = await smallFile(join(folder, tag!));
  const source =
    contentDigest(local) === model.digest
      ? undefined
      : await smallFile(join(blobs, "sha256-" + model.digest));
  for (const descriptor of verifiedDescriptors(local, model.digest, source)) {
    const file = join(blobs, descriptor.digest.replace(":", "-"));
    if (
      (await lstat(file)).size !== descriptor.size ||
      "sha256:" + (await hashFile(file, signal)) !== descriptor.digest
    )
      throw new ManagedError("A model file failed integrity verification.");
  }
}
export async function treeDigest(root: string, signal: AbortSignal) {
  const hashes: string[] = [];
  async function walk(relative: string, depth: number) {
    signal.throwIfAborted();
    if (depth > 6) throw new ManagedError("Unexpected runtime directory.");
    const entries = await readdir(join(root, relative), {
      withFileTypes: true,
    });
    if (entries.length > 128)
      throw new ManagedError("Unexpected runtime contents.");
    for (const entry of entries) {
      const name = relative + entry.name;
      if (entry.isSymbolicLink())
        throw new ManagedError("Linked runtime files are blocked.");
      if (entry.isDirectory()) await walk(name + "/", depth + 1);
      else if (entry.isFile() && hashes.length < 75)
        hashes.push(name + " " + (await hashFile(join(root, name), signal)));
      else throw new ManagedError("Unexpected runtime file.");
    }
  }
  await directoryInfo(root);
  await walk("", 0);
  return createHash("sha256").update(hashes.sort().join("\n")).digest("hex");
}

export async function downloadRuntime(
  path: string,
  signal: AbortSignal,
  report: (p: Transfer) => void,
  request: typeof fetch = fetch,
) {
  let url: string = runtimeRelease.url;
  let response: Response | undefined;
  const abort = AbortSignal.any([signal, AbortSignal.timeout(3600000)]);
  for (let i = 0; i < 3; i++) {
    response = await request(url, {
      redirect: "manual",
      credentials: "omit",
      signal: abort,
    });
    if (response.status === 200) break;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status))
      throw new ManagedError("The official runtime download was unavailable.");
    const next = new URL(location);
    if (
      next.origin !== "https://release-assets.githubusercontent.com" ||
      next.username ||
      next.password
    )
      throw new ManagedError("The runtime download changed source.");
    url = next.href;
  }
  if (response?.status !== 200 || !response.body)
    throw new ManagedError("The runtime download was unavailable.");
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== archiveBytes)
    throw new ManagedError("Unexpected runtime download size.");
  const file = await open(path, "wx", 0o600);
  const hash = createHash("sha256"),
    update = meter("Ollama", archiveBytes, report);
  let received = 0;
  const reader = response.body.getReader();
  try {
    update(0);
    for (;;) {
      abort.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > archiveBytes)
        throw new ManagedError("The runtime exceeded its expected size.");
      hash.update(chunk.value);
      await file.writeFile(chunk.value);
      update(received);
    }
    await file.sync();
  } finally {
    await reader.cancel().catch(() => undefined);
    await file.close();
  }
  if (received !== archiveBytes || hash.digest("hex") !== runtimeRelease.sha)
    throw new ManagedError(
      "Incomplete or unverified archive. No runtime was launched.",
    );
}

export type ManagedProgress = (
  stage: "runtime" | "models",
  message: string,
  transfer?: Transfer,
) => void;
export interface InstallRequest {
  paths: StoragePaths;
  model: Model;
  source: "download" | "cache";
  approved: boolean;
}
const binName = "ollama-" + runtimeRelease.version;
export function archivePath(paths: StoragePaths) {
  return join(paths.downloads, binName + "-windows-amd64.zip");
}
export async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export class ManagedRuntime {
  private child: ChildProcess | undefined;
  private home: StoragePaths | undefined;
  constructor(private readonly client: Ollama) {}
  get paths() {
    return this.home;
  }
  private stop = () => {
    const child = this.child;
    if (child && child.exitCode === null && !child.killed) child.kill();
    this.child = undefined;
    this.home = undefined;
    process.off("exit", this.stop);
  };
  dispose() {
    this.stop();
  }
  private async ownsEndpoint(signal: AbortSignal) {
    const pid = this.child?.pid;
    if (!pid || this.child?.exitCode !== null) return false;
    const sys = system();
    const { stdout } = await execute(
      join(sys.path, "netstat.exe"),
      ["-ano", "-p", "tcp"],
      {
        env: sys.env,
        cwd: sys.path,
        windowsHide: true,
        signal,
        timeout: 8000,
        maxBuffer: 4194304,
      },
    );
    return (
      this.child?.pid === pid &&
      this.child.exitCode === null &&
      stdout.split(/\r?\n/).some((line) => {
        const fields = line.trim().split(/\s+/);
        return (
          fields[0] === "TCP" &&
          fields[1] === "127.0.0.1:11434" &&
          fields[2] === "0.0.0.0:0" &&
          fields.at(-1) === String(pid)
        );
      })
    );
  }
  private async launch(
    paths: StoragePaths,
    source: InstallRequest["source"],
    signal: AbortSignal,
    report: ManagedProgress,
  ) {
    const sys = system();
    const runtime = join(paths.runtime, binName);
    const archive = archivePath(paths);
    if (!(await exists(runtime))) {
      if (!(await exists(archive))) {
        if (source !== "download")
          throw new ManagedError("A verified cached archive is required.");
        const partial = archive + "." + randomUUID() + ".partial";
        await downloadRuntime(partial, signal, (p) =>
          report("runtime", "Downloading Ollama", p),
        );
        await rename(partial, archive);
      }
      report("runtime", "Verifying the official Ollama archive");
      if ((await hashFile(archive, signal)) !== runtimeRelease.sha)
        throw new ManagedError(
          "The runtime archive failed verification. Choose another download folder.",
        );
      const staging = join(paths.runtime, "install-" + randomUUID());
      await mkdir(staging, { mode: 0o700 });
      report("runtime", "Extracting the verified runtime");
      await execute(
        join(sys.path, "tar.exe"),
        ["-xf", archive, "-C", staging],
        {
          signal,
          windowsHide: true,
          env: sys.env,
          cwd: sys.path,
          timeout: 300000,
        },
      );
      if ((await treeDigest(staging, signal)) !== runtimeRelease.tree)
        throw new ManagedError("The extracted runtime failed verification.");
      await rename(staging, runtime);
    }
    report("runtime", "Checking runtime files and local port");
    if ((await treeDigest(runtime, signal)) !== runtimeRelease.tree)
      throw new ManagedError(
        "The runtime files changed. No executable was started.",
      );
    const probe = await discoverRuntime((s) => this.client.inspect(s), signal);
    if (probe.status !== "unreachable")
      throw new ManagedError(
        "The local port is in use. No service was replaced.",
      );
    await directoryInfo(paths.models);
    await directoryInfo(paths.cache);
    signal.throwIfAborted();
    const child = spawn(join(runtime, "ollama.exe"), ["serve"], {
      windowsHide: true,
      stdio: "ignore",
      cwd: runtime,
      env: {
        ...sys.env,
        HOME: paths.cache,
        USERPROFILE: paths.cache,
        TEMP: paths.cache,
        TMP: paths.cache,
        OLLAMA_MODELS: paths.models,
        OLLAMA_NO_CLOUD: "1",
        OLLAMA_HOST: "127.0.0.1:11434",
        OLLAMA_MAX_LOADED_MODELS: "1",
        OLLAMA_NUM_PARALLEL: "1",
      },
    });
    this.child = child;
    const ended = () => {
      if (this.child === child) {
        this.child = undefined;
        this.home = undefined;
        process.off("exit", this.stop);
      }
    };
    child.once("exit", ended);
    child.once("error", ended);
    process.once("exit", this.stop);
    try {
      for (let i = 0; i < 40 && this.child === child; i++) {
        await wait(500, undefined, { signal });
        const ready = await discoverRuntime(
          (s) => this.client.inspect(s),
          signal,
        );
        if (
          ready.status === "online" &&
          ready.version === runtimeRelease.version &&
          (await this.ownsEndpoint(signal))
        ) {
          this.home = paths;
          return;
        }
      }
      throw new ManagedError("Could not confirm the managed local service.");
    } catch (error) {
      this.stop();
      throw error;
    }
  }
  async install(
    request: InstallRequest,
    signal: AbortSignal,
    report: ManagedProgress,
  ) {
    const { paths, model, source } = request;
    if (request.approved !== true || !supported || !registry.includes(model))
      throw new ManagedError(
        "A supported machine and explicit approval are required.",
      );
    signal.throwIfAborted();
    const plan = await planStorage(paths, model.bytes, !!this.home);
    if (!plan.ready)
      throw new ManagedError("Insufficient space. Choose another location.");
    await createStorage(paths);
    const lock = (path: string) => setupStore(join(path, ".kernivio-writers"));
    return lock(paths.runtime).exclusive(() =>
      lock(paths.models).exclusive(() =>
        lock(paths.downloads).exclusive(async () => {
          if (!this.home) await this.launch(paths, source, signal, report);
          if (
            !this.home ||
            this.home.models !== paths.models ||
            !(await this.ownsEndpoint(signal))
          )
            throw new ManagedError("Cannot confirm the model destination.");
          const { free } = await directoryInfo(paths.models);
          report("models", "Checking the approved model revision");
          await this.client.install(
            model,
            free,
            true,
            signal,
            (message) => report("models", message),
            undefined,
            (event) => report("models", "Resolving model layers", event),
          );
          signal.throwIfAborted();
          if (!(await this.ownsEndpoint(signal)))
            throw new ManagedError("The local service changed during setup.");
          report("models", "Verifying model files in the selected folder");
          await verifyStorage(paths.models, model, signal);
        }),
      ),
    );
  }
}
