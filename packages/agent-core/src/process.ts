import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join, isAbsolute, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { sensitive } from "@kernivio/autocomplete-engine";
import type { Command } from "./index.js";

export interface Invocation {
  kind: "command";
  operation: "terminal" | "test";
  cwd: string;
  executable: string;
  args: readonly string[];
}
export interface Result {
  text: string;
  exit?: number;
  tests?: number;
}
export function bounded(value: string) {
  if (sensitive.test(value)) return "[sensitive output withheld]";
  let text = "";
  for (const c of value
    .replace(/[\p{Cf}]/gu, "")
    .replace(/\p{Cc}/gu, (c) => (c === "\n" ? c : " "))) {
    if (Buffer.byteLength(text + c) > 1200) return text + "…";
    text += c;
  }
  return text;
}

async function executable(path: string, cwd: string) {
  if (!isAbsolute(path)) throw Error("Missing runtime");
  const exe = await realpath(path);
  const rel = relative(cwd, exe);
  if (!isAbsolute(rel) && !rel.startsWith(".." + sep))
    throw Error("Workspace executable");
  return exe;
}

// Include only a test's matching TypeScript source. It is named explicitly in
// the permission flags reviewed by the host and hashed again after approval.
export function commandInput(call: Command, path: string) {
  if (/\.[cm]?js$|\.json$/i.test(path)) return true;
  return (
    call.tool === "test" &&
    /\.test\.[cm]?js$/.test(call.task) &&
    path === call.task.replace(/\.test\.[cm]?js$/, ".ts")
  );
}
export async function resolveCommand(
  call: Command,
  cwd: string,
  node: string,
  files: readonly string[],
): Promise<Invocation> {
  const exe = await executable(node, cwd);
  const args = call.tool === "test" ? [call.task] : call.args;
  if (call.tool === "terminal" && call.executable !== "node")
    throw Error("Unsupported command");
  if (call.tool === "terminal" && args.length === 1 && args[0] === "--version")
    return {
      kind: "command",
      operation: call.tool,
      cwd,
      executable: exe,
      args: ["--version"],
    };
  const check =
    call.tool === "terminal" && args.length === 2 && args[0] === "--check";
  const name = args.at(-1);
  if (
    !name ||
    (!check && args.length !== 1) ||
    !files.includes(name) ||
    !/^[\w/.-]+\.[cm]?js$/i.test(name) ||
    name.startsWith("-")
  )
    throw Error("Expected a local JavaScript file");
  const reads = files
    .filter((path) => commandInput(call, path))
    .map((path) => join(cwd, path));
  if (
    reads.some((path) => /[*?,\r\n]/.test(path)) ||
    reads.join("").length + reads.length * 20 > 20000
  )
    throw Error("Unsupported read scope");
  const flags =
    call.tool === "test" ? ["--test-reporter=tap"] : check ? ["--check"] : [];
  return {
    kind: "command",
    operation: call.tool,
    cwd,
    executable: exe,
    args: [
      "--permission",
      ...reads.map((file) => "--allow-fs-read=" + file),
      ...flags,
      join(cwd, name),
    ],
  };
}

function run(
  exe: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  git = false,
) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
    ...(git
      ? {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_DIR: join(cwd, ".git"),
          GIT_WORK_TREE: cwd,
        }
      : {}),
  };
  return new Promise<{ exit: number; out: string; err: string }>(
    (resolve, reject) => {
      const child = execFile(
        exe,
        [...args],
        {
          cwd,
          env,
          signal,
          shell: false,
          windowsHide: true,
          timeout: git ? 5000 : 15000,
          killSignal: "SIGKILL",
          maxBuffer: git ? 262144 : 65536,
          encoding: "utf8",
        },
        (error, out, err) => {
          if (
            error &&
            (typeof error.code !== "number" ||
              error.killed ||
              (git && !(args[3] === "rev-parse" && error.code === 1)))
          ) {
            reject(Error("Process failed"));
            return;
          }
          resolve({
            exit: typeof error?.code === "number" ? error.code : 0,
            out,
            err,
          });
        },
      );
      child.stdin?.end();
    },
  );
}
export async function execute(
  command: Invocation,
  signal: AbortSignal,
): Promise<Result> {
  const { exit, out, err } = await run(
    command.executable,
    command.args,
    command.cwd,
    signal,
  );
  signal.throwIfAborted();
  const text = bounded(out + "\n" + err);
  if (command.operation !== "test") return { exit, text };
  const count = Number(
    out.match(/^# pass (\d+)\r?\n# fail 0\r?\n# cancelled 0\r?$/m)?.[1] ?? 0,
  );
  return { exit, text, tests: count };
}

export async function gitView(
  cwd: string,
  git: string,
  files: string[],
  read: (path: string) => Promise<string | undefined>,
  deleted: (path: string) => Promise<boolean>,
  diff: boolean,
  only: string | undefined,
  signal: AbortSignal,
  scope?: "staged" | "working" | { base: string },
) {
  if (
    typeof scope === "object" &&
    (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,99}$/.test(scope.base) ||
      scope.base.includes(".."))
  )
    throw Error("Invalid local base");
  if (!(await lstat(join(cwd, ".git"))).isDirectory())
    throw Error("Not a local repository");
  const exe = await executable(git, cwd);
  const invoke = async (...args: string[]) =>
    (
      await run(
        exe,
        ["--no-pager", "-c", "core.fsmonitor=false", ...args],
        cwd,
        signal,
        true,
      )
    ).out;
  const tracked = new Map<string, string>();
  if (typeof scope !== "object")
    for (const entry of (await invoke("ls-files", "--stage", "-z")).split(
      "\0",
    )) {
      if (scope && /^[0-7]+ [a-f0-9]+ [123]\t/.test(entry))
        throw Error("Unresolved index");
      const match = entry.match(/^100(?:644|755) ([a-f0-9]{40,64}) 0\t(.+)$/u);
      if (match) tracked.set(match[2]!, match[1]!);
    }
  async function tree(rev: string) {
    const entries = new Map<string, string>();
    for (const entry of (await invoke("ls-tree", "-rz", rev)).split("\0")) {
      const match = entry.match(
        /^100(?:644|755) blob ([a-f0-9]{40,64})\t(.+)$/u,
      );
      if (match) entries.set(match[2]!, match[1]!);
    }
    return entries;
  }
  const tip =
    scope === "working"
      ? ""
      : (await invoke("rev-parse", "--verify", "--quiet", "HEAD")).trim();
  let head = tip ? await tree(tip) : new Map<string, string>();
  if (typeof scope === "object") {
    if (!tip) throw Error("Missing HEAD");
    const base = (
      await invoke("merge-base", tip, "refs/heads/" + scope.base)
    ).trim();
    if (!/^[a-f0-9]{40,64}$/.test(base)) throw Error("No common base");
    tracked.clear();
    for (const [path, hash] of head) tracked.set(path, hash);
    head = await tree(base);
  }
  const lines: string[] = [];
  function show(label: string, before: string, after: string) {
    if (
      sensitive.test(before) ||
      sensitive.test(after) ||
      /[\0\uFFFD\p{Cf}]/u.test(before + after)
    )
      return;
    const a = before ? before.split(/\r?\n/) : [],
      b = after ? after.split(/\r?\n/) : [];
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    let j = a.length,
      k = b.length;
    while (j > i && k > i && a[j - 1] === b[k - 1]) {
      j--;
      k--;
    }
    if (j > i || k > i)
      lines.push(
        label + " L" + (i + 1),
        ...a.slice(i, Math.min(j, i + 12)).map((s) => "-" + s),
        ...b.slice(i, Math.min(k, i + 12)).map((s) => "+" + s),
      );
  }
  const present = new Set(files);
  for (const path of new Set([
    ...tracked.keys(),
    ...head.keys(),
    ...(scope ? [] : files),
  ])) {
    signal.throwIfAborted();
    if (only && only !== path) continue;
    if (lines.length >= 40) break;
    if (scope && scope !== "working" && head.get(path) === tracked.get(path))
      continue;
    if (scope && /[\p{Cc}\p{Cf}]/u.test(path)) continue;
    const text = present.has(path) ? await read(path) : undefined;
    if (text === undefined && !(await deleted(path))) continue;
    const prior = head.get(path),
      hash = tracked.get(path);
    const staged = prior === hash ? " " : !prior ? "A" : !hash ? "D" : "M";
    const oid =
      text !== undefined && hash
        ? createHash(hash.length === 64 ? "sha256" : "sha1")
            .update("blob " + Buffer.byteLength(text) + "\0" + text)
            .digest("hex")
        : undefined;
    const work = hash
      ? text === undefined
        ? "D"
        : oid === hash
          ? " "
          : "M"
      : text !== undefined
        ? "?"
        : " ";
    if (staged === " " && work === " ") continue;
    if (scope === "working" && work === " ") continue;
    if (!diff) {
      lines.push(
        (staged === " " && work === "?" ? "??" : staged + work) + " " + path,
      );
      continue;
    }
    if (!hash && !prior) continue;
    const indexed = hash ? await invoke("cat-file", "blob", hash) : "";
    if (staged !== " " && scope !== "working")
      show(
        (typeof scope === "object" ? "branch " : "staged ") + path,
        prior ? await invoke("cat-file", "blob", prior) : "",
        indexed,
      );
    if ((!scope || scope === "working") && hash && work !== " ")
      show("working " + path, indexed, text ?? "");
  }
  if (scope) return bounded(lines.join("\n"));
  return bounded(
    ["Eligible files (index / working tree)", ...lines].join("\n"),
  );
}
