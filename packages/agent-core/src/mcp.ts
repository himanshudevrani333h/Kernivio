import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative } from "node:path";
import { z } from "zod";
import type { HostScope } from "./index.js";
import {
  validateOperation,
  parseResult,
  type McpSessionHost,
  type McpResult,
} from "./mcp-operations.js";
export type {
  McpSessionHost,
  McpResult,
  McpOperation,
} from "./mcp-operations.js";

const version = "2025-11-25";
const name = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);
const server = z.strictObject({
  transport: z.literal("stdio"),
  script: z
    .string()
    .max(1024)
    .regex(/\.mjs$/)
    .refine((s) => isAbsolute(s) && !/^[/\\]{2}|[*?,\p{Cf}\p{Cc}]/u.test(s)),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const kinds = ["tools", "resources", "prompts"] as const;
const capability = z.object({ listChanged: z.boolean().optional() }).optional();
const hello = z.object({
  protocolVersion: z.literal(version),
  serverInfo: z.object({ name, version: name }),
  capabilities: z.object({
    tools: capability,
    resources: capability,
    prompts: capability,
  }),
});
const tool = z.object({
  outputSchema: z.unknown().optional(),
  name: name.regex(/^[a-zA-Z0-9_.-]+$/),
  inputSchema: z.object({ type: z.literal("object") }).passthrough(),
});
const resource = z.object({
  name,
  uri: z
    .string()
    .max(1024)
    .url()
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
});
const prompt = z.object({
  name,
  arguments: z
    .array(z.object({ name, required: z.boolean().optional() }))
    .max(16)
    .optional(),
});
export interface McpCatalog {
  server: z.infer<typeof hello>["serverInfo"];
  tools: z.infer<typeof tool>[];
  resources: z.infer<typeof resource>[];
  prompts: z.infer<typeof prompt>[];
}
export interface McpLaunch {
  executable: string;
  args: readonly string[];
  cwd: string;
  sha256: string;
}
export interface McpHost {
  /** Standalone Node path chosen by the trusted host, never by a server or model. */
  node?: string;
  scope: () => HostScope;
  approve: (launch: McpLaunch, signal: AbortSignal) => Promise<boolean>;
}

async function verify(config: z.infer<typeof server>) {
  const path = await realpath(config.script);
  const stat = await lstat(config.script);
  if (
    relative(path, config.script) !== "" ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 256 * 1024 ||
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex") !== config.sha256
  )
    throw Error();
  return path;
}

async function until<T>(signal: AbortSignal, pending: () => Promise<T>) {
  signal.throwIfAborted();
  let abort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(Error());
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([pending(), stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Only a host-owned descriptor can start a session. No raw JSON-RPC API is exposed.
export async function discoverMcp(
  input: unknown,
  host: McpHost,
  cancel: AbortSignal,
): Promise<McpCatalog> {
  return (await sessionFor(input, host, cancel)).catalog;
}
export async function runMcp(
  input: unknown,
  host: McpSessionHost,
  cancel: AbortSignal,
): Promise<McpResult | undefined> {
  return (await sessionFor(input, host, cancel, host)).result;
}
async function sessionFor(
  input: unknown,
  host: McpHost,
  cancel: AbortSignal,
  interaction?: McpSessionHost,
) {
  const signal = AbortSignal.any([
    cancel,
    AbortSignal.timeout(interaction ? 120000 : 30000),
  ]);
  const initial = host.scope();
  const { session, mode } = initial;
  const roots = [...initial.roots];
  function guard() {
    signal.throwIfAborted();
    const current = host.scope();
    if (
      typeof session !== "symbol" ||
      current.session !== session ||
      current.trusted !== true ||
      current.local !== true ||
      !["agent", "debug"].includes(mode) ||
      current.mode !== mode ||
      !roots.length ||
      current.roots.length !== roots.length ||
      roots.some(
        (r, i) => !Number.isSafeInteger(r) || r < 0 || current.roots[i] !== r,
      )
    )
      throw Error();
  }
  let exchangeSignal: AbortSignal | undefined;
  try {
    guard();
    const config = server.parse(input);
    const executable = host.node ?? process.execPath;
    if (
      !isAbsolute(executable) ||
      /^[/\\]{2}/.test(executable) ||
      !/^node(?:\.exe)?$/i.test(basename(executable)) ||
      (!host.node && !process.allowedNodeEnvironmentFlags.has("--allow-net"))
    )
      throw Error();
    const script = await verify(config);
    const launch = {
      executable,
      cwd: dirname(script),
      args: [
        "--permission",
        "--no-allow-net",
        "--allow-fs-read=" + script,
        script,
      ],
      sha256: config.sha256,
    };
    guard();
    const approved = await until(signal, () =>
      host.approve(structuredClone(launch), signal),
    );
    if (approved !== true) throw Error();
    guard();
    if ((await verify(config)) !== script) throw Error();
    guard();
    exchangeSignal = interaction
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const catalog = await exchange(launch, guard, exchangeSignal, interaction);
    guard();
    return catalog;
  } catch {
    if (cancel.aborted) throw Error("MCP discovery cancelled.");
    if (signal.aborted || exchangeSignal?.aborted)
      throw Error("MCP discovery timed out.");
    throw Error("MCP discovery denied or unavailable.");
  }
}

async function exchange(
  launch: McpLaunch,
  guard: () => void,
  signal: AbortSignal,
  interaction?: McpSessionHost,
) {
  const child = spawn(launch.executable, launch.args, {
    cwd: launch.cwd,
    windowsHide: true,
    shell: false,
    env:
      process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  let failed = false;
  const stop = () => {
    if (failed) return;
    failed = true;
    child.kill("SIGKILL");
  };
  child.on("error", stop);
  child.stdout.on("error", stop);
  child.stdin.on("error", stop);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  signal.addEventListener("abort", stop, { once: true });
  const reader = child.stdout[Symbol.asyncIterator]();
  let id = 0,
    total = 0;
  function write(message: object) {
    guard();
    signal.throwIfAborted();
    if (failed || !child.stdin.writable) throw Error();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  async function request(method: string, params: object) {
    const deadline = interaction ? setTimeout(stop, 10000) : undefined;
    try {
      return await receive(method, params);
    } finally {
      clearTimeout(deadline);
    }
  }
  async function receive(method: string, params: object) {
    write({ id: ++id, method, params });
    const parts: Buffer[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.next();
      guard();
      signal.throwIfAborted();
      if (next.done || failed) throw Error();
      const chunk: Buffer = next.value;
      size += chunk.length;
      total += chunk.length;
      if (size > 65536 || total > 262144) throw Error();
      parts.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline < 0) continue;
      if (newline !== chunk.length - 1) throw Error();
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(parts),
      );
      return z
        .strictObject({
          jsonrpc: z.literal("2.0"),
          id: z.literal(id),
          result: z.record(z.string(), z.unknown()),
        })
        .parse(JSON.parse(raw)).result;
    }
  }
  try {
    const init = hello.parse(
      await request("initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "kernivio", version: "0.0.1" },
      }),
    );
    write({ method: "notifications/initialized" });
    const catalog: McpCatalog = {
      server: init.serverInfo,
      tools: [],
      resources: [],
      prompts: [],
    };
    for (const kind of kinds) {
      if (!init.capabilities[kind]) continue;
      const seen = new Set<string>(),
        cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await request(kind + "/list", cursor ? { cursor } : {});
        for (const raw of z.array(z.unknown()).max(64).parse(page[kind])) {
          const key =
            kind === "resources"
              ? resource.parse(raw).uri
              : z.object({ name }).parse(raw).name;
          if (seen.has(key) || seen.size >= 64) throw Error();
          seen.add(key);
          if (kind === "tools") catalog.tools.push(tool.parse(raw));
          else if (kind === "resources")
            catalog.resources.push(resource.parse(raw));
          else catalog.prompts.push(prompt.parse(raw));
        }
        cursor = z.string().min(1).max(256).optional().parse(page.nextCursor);
        if (cursor) {
          if (cursors.has(cursor) || cursors.size >= 3) throw Error();
          cursors.add(cursor);
        }
      } while (cursor);
    }
    guard();
    signal.throwIfAborted();
    let result: McpResult | undefined;
    if (interaction) {
      const selected = await until(signal, () =>
        interaction.select(structuredClone(catalog), signal),
      );
      guard();
      if (selected !== undefined) {
        const call = validateOperation(catalog, selected);
        const approved = await until(signal, () =>
          interaction.approveOperation(structuredClone(call), signal),
        );
        guard();
        if (approved === true)
          result = parseResult(call, await request(call.method, call.params));
      }
    }
    child.stdin.end();
    // Reject extra frames even if they arrive separately after the final reply.
    child.stdout.on("data", stop);
    child.stdout.resume();
    const timeout = setTimeout(stop, 1000);
    await closed;
    clearTimeout(timeout);
    if (failed || child.exitCode !== 0) throw Error();
    return { catalog, result };
  } finally {
    if (child.exitCode === null) stop();
    await closed;
    signal.removeEventListener("abort", stop);
  }
}
