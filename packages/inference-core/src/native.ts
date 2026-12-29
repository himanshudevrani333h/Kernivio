import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { sampleMemory } from "@kernivio/hardware-profiler";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { cpuFiles, gguf } from "./native-manifest.js";
import { exchange, type LocalEndpoint } from "./native-transport.js";
import { InferenceError, estimatedBytes, registry, MiB } from "./registry.js";

export type NativeBackend = "llama.cpp" | "mlx" | "compatible";
export type NativeTarget =
  | { kind: "llama.cpp"; executable: string; weights: string }
  | ({ kind: "compatible" | "mlx" } & LocalEndpoint);
export interface NativeScope {
  trusted: boolean;
  remote: boolean;
}
export function nativeAvailability(
  kind: NativeBackend,
  scope: NativeScope,
  platform = process.platform,
  arch = process.arch,
  wsl = !!process.env.WSL_DISTRO_NAME || !!process.env.WSL_INTEROP,
) {
  if (!scope.trusted || scope.remote || wsl)
    return "Open a trusted local window outside WSL, SSH or containers.";
  if (
    !["win32", "linux", "darwin"].includes(platform) ||
    !["x64", "arm64"].includes(arch)
  )
    return "Unsupported local platform or processor.";
  if (kind === "llama.cpp" && (platform !== "win32" || arch !== "x64"))
    return "The verified CPU package requires Windows x64.";
  if (kind === "mlx" && (platform !== "darwin" || arch !== "arm64"))
    return "MLX requires a local Apple Silicon host.";
  return undefined;
}

async function regular(path: string) {
  if (
    !isAbsolute(path) ||
    /^[\\/]{2}/.test(path) ||
    path !== resolve(path) ||
    (process.platform === "win32" && !/^[A-Za-z]:\\[^:]+$/.test(path))
  )
    throw new InferenceError("Select a local absolute path.");
  for (let p = path; ; p = dirname(p)) {
    const stat = await lstat(p);
    if (
      stat.isSymbolicLink() ||
      (p === path ? !stat.isFile() : !stat.isDirectory())
    )
      throw new InferenceError("Linked or non-regular runtime path.");
    if (dirname(p) === p) break;
  }
  const normalized = (p: string) =>
    process.platform === "win32" ? p[0]!.toUpperCase() + p.slice(1) : p;
  if (normalized(await realpath(path)) !== normalized(path))
    throw new InferenceError("Noncanonical runtime path.");
}

async function verify(
  path: string,
  expected: string,
  limit: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  await regular(path);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const b of createReadStream(path, { signal })) {
    bytes += b.length;
    if (bytes > limit)
      throw new InferenceError("Oversized local runtime file.");
    hash.update(b);
  }
  if (hash.digest("hex") !== expected)
    throw new InferenceError(
      "Unverified binary or model. Restore the pinned package.",
    );
}
export async function verifyNativePackage(
  executable: string,
  weights: string,
  signal: AbortSignal,
) {
  if (basename(executable) !== "llama-server.exe")
    throw new InferenceError("Choose the pinned llama-server.exe.");
  await regular(executable);
  const folder = dirname(executable);
  const files = await readdir(folder);
  if (
    files.some((name) => !Object.hasOwn(cpuFiles, name)) ||
    Object.keys(cpuFiles).some(
      (name) =>
        (name.endsWith(".dll") || name === "llama-server.exe") &&
        !files.includes(name),
    )
  )
    throw new InferenceError("Unexpected or missing native runtime files.");
  for (const name of files)
    await verify(join(folder, name), cpuFiles[name]!, 8388608, signal);
  await verify(weights, gguf.digest, gguf.bytes, signal);
  signal.throwIfAborted();
}

// Fixed supervisor code. No user text, tokens or file names are interpolated.
// A closed parent pipe also ends the server if the extension host crashes.
const supervisor = String.raw`
const {spawn}=require("node:child_process");
const {join}=require("node:path");
const {SystemRoot,PATH,LLAMA_API_KEY,LLAMA_ARG_ALIAS}=process.env;
const child=spawn(join(process.cwd(),"llama-server.exe"),[
  "--model",process.argv[1],"--host","127.0.0.1","--port","0",
  "--offline","--no-webui","--no-mmproj","--device","none",
  "--gpu-layers","0","--threads","2","--parallel","1","--ctx-size","1024",
],{env:{SystemRoot,PATH,LLAMA_API_KEY,LLAMA_ARG_ALIAS},stdio:["ignore","pipe","pipe"],windowsHide:true});
const stop=()=>{if(child.exitCode===null&&!child.killed) child.kill()};
const timer=setTimeout(stop,95000);
process.stdin.on("end",stop).on("error",stop).resume();
process.stdout.on("error",stop);
process.on("exit",stop);
child.on("error",()=>process.exit(1));
child.on("close",()=>{clearTimeout(timer);process.exit(0)});
let sent=false;
for(const stream of [child.stdout,child.stderr]){
  let tail="";
  stream.on("data",chunk=>{
    if(sent)return;
    tail=(tail+chunk.toString()).slice(-16384);
    const match=/listening on http:\/\/(?:localhost|127\.0\.0\.1):([0-9]{1,5})\s/.exec(tail);
    if(match){sent=true;process.stdout.write(match[1]+"\n")}
  });
}
`;

async function managed(
  executable: string,
  weights: string,
  prompt: string,
  signal: AbortSignal,
  guard: () => void,
  onListening?: (port: number) => void,
) {
  await verifyNativePackage(executable, weights, signal);
  guard();
  if (
    (await sampleMemory()).free <
    estimatedBytes(registry[0]!, 1024) + 256 * MiB
  )
    throw new InferenceError("Insufficient free memory for native inference.");
  const token = randomBytes(32).toString("hex");
  const model = randomBytes(24).toString("hex");
  const system = process.env.SystemRoot;
  if (!system || !isAbsolute(system))
    throw new InferenceError("Missing Windows runtime.");
  const child = spawn(process.execPath, ["-e", supervisor, "--", weights], {
    cwd: dirname(executable),
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      SystemRoot: system,
      PATH: join(system, "System32"),
      ELECTRON_RUN_AS_NODE: "1",
      LLAMA_API_KEY: token,
      LLAMA_ARG_ALIAS: model,
    },
  });
  const lost = new AbortController();
  const finished = new Promise<void>((done) =>
    child.once("close", () => {
      lost.abort();
      done();
    }),
  );
  child.on("error", () => lost.abort());
  child.stdin.on("error", () => lost.abort());
  const active = AbortSignal.any([signal, lost.signal]);
  const close = () => child.stdin.destroy();
  active.addEventListener("abort", close, { once: true });
  try {
    const port = await new Promise<number>((ok, fail) => {
      const reject = () =>
        fail(new InferenceError("Native runtime stopped before startup."));
      if (active.aborted) return reject();
      active.addEventListener("abort", reject, { once: true });
      let line = "";
      child.stdout.on("error", reject).on("data", (buf: Buffer) => {
        line += buf.toString();
        if (line.length > 6) return reject();
        if (/^\d{1,5}\n$/.test(line)) ok(Number(line));
      });
    });
    guard();
    onListening?.(port);
    const response = await exchange(
      { child: true, port, model, token },
      prompt,
      active,
      guard,
    );
    active.throwIfAborted();
    return response;
  } finally {
    close();
    await finished;
  }
}

const external = z
  .object({
    kind: z.enum(["compatible", "mlx"]),
    port: z.number().int(),
    model: z.string(),
    token: z.string(),
    certificate: z.string().max(16384),
  })
  .strict();

export async function nativeChat(
  request: NativeTarget,
  prompt: string,
  signal: AbortSignal,
  scope: () => NativeScope,
  approve: () => Promise<boolean>,
  onListening?: (port: number) => void,
) {
  const target = { ...request };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
  function guard() {
    deadline.throwIfAborted();
    const reason = nativeAvailability(target.kind, scope());
    if (reason) throw new InferenceError(reason);
  }
  try {
    guard();
    if (
      !prompt.trim() ||
      Buffer.byteLength(prompt) > 768 ||
      prompt.includes("<|") ||
      prompt.includes("\0")
    )
      throw new InferenceError(
        "Enter a short message without model control tokens.",
      );
    if (!(await approve()))
      throw new InferenceError("Native request declined.");
    guard();
    let result;
    if (target.kind === "llama.cpp")
      result = await managed(
        target.executable,
        target.weights,
        prompt,
        deadline,
        guard,
        onListening,
      );
    else {
      const parsed = external.parse(target);
      if (parsed.kind === "mlx" && parsed.model !== "default_model")
        throw new InferenceError("Select a preloaded MLX model.");
      result = await exchange(parsed, prompt, deadline, guard);
    }
    guard();
    return result;
  } catch (error) {
    if (deadline.aborted)
      throw new InferenceError("Native request cancelled or timed out.");
    if (error instanceof InferenceError) throw error;
    throw new InferenceError(
      "Native request failed. Check the package, endpoint and certificate. Retry explicitly.",
    );
  }
}
