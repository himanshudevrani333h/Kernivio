import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { sensitive } from "@kernivio/autocomplete-engine";
import {
  workspaceFiles,
  workspaceTargets,
  workspaceRoots,
} from "@kernivio/codebase-indexer";
import type { Mutation } from "./index.js";

type State = { text: string; mode: number } | null;
type Entry = { path: string; before: State; after: State };
export interface Change {
  kind: "change";
  operation: Mutation["tool"] | "rollback";
  cwd: string;
  entries: readonly Entry[];
}
function checkText(text: string) {
  if (
    Buffer.byteLength(text) > 32768 ||
    sensitive.test(text) ||
    /[\p{Cf}\p{Cs}]|@generated|code generated .*do not edit/iu.test(text) ||
    /\p{Cc}/u.test(text.replace(/[\r\n\t]/g, ""))
  )
    throw Error("Excluded content");
}
function same(a: State, b: State) {
  return a?.text === b?.text && a?.mode === b?.mode;
}
async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export async function filesFor(
  paths: readonly string[],
  clean: (absolute: string) => boolean,
) {
  const roots = await workspaceRoots(paths);
  const read = await workspaceFiles(roots);
  const resolve = await workspaceTargets(roots);
  async function target(root: number, name: string) {
    const absolute = await resolve(root, name);
    if (!absolute || !clean(absolute)) throw Error("Excluded or dirty");
    return absolute;
  }
  async function snapshot(root: number, name: string): Promise<State> {
    const absolute = await target(root, name);
    if (await absent(absolute)) return null;
    const text = await read(root, name);
    if (text === undefined) throw Error("Excluded");
    checkText(text);
    const stat = await lstat(absolute);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== Buffer.byteLength(text)
    )
      throw Error("Unsupported file");
    return { text, mode: stat.mode & 0o777 };
  }
  async function prepare(call: Mutation): Promise<Change> {
    const { root, path, tool } = call;
    const cwd = roots[root]!;
    const before = await snapshot(root, path);
    const entries: Entry[] = [];
    if (tool === "create") {
      if (before) throw Error("Occupied");
      checkText(call.content);
      entries.push({
        path,
        before,
        after: {
          text: call.content,
          mode: process.platform === "win32" ? 0o666 : 0o600,
        },
      });
    } else {
      if (!before) throw Error("Missing");
      if (tool === "patch") {
        const index = before.text.indexOf(call.original);
        if (
          index < 0 ||
          index !== before.text.lastIndexOf(call.original) ||
          call.original === call.replacement
        )
          throw Error("Expected one matching range");
        const text =
          before.text.slice(0, index) +
          call.replacement +
          before.text.slice(index + call.original.length);
        checkText(text);
        entries.push({ path, before, after: { ...before, text } });
      } else {
        entries.push({ path, before, after: null });
        if (tool === "rename") {
          if (await snapshot(root, call.destination)) throw Error("Occupied");
          entries.push({ path: call.destination, before: null, after: before });
        }
      }
    }
    return { kind: "change", operation: tool, cwd, entries };
  }
  async function commit(root: number, change: Change, guard: () => void) {
    const resolved = new Map<Entry, string>();
    for (const entry of change.entries) {
      if (entry.before && !(entry.before.mode & 0o200))
        throw Error("Read-only file");
      if (!same(await snapshot(root, entry.path), entry.before))
        throw Error("Conflict");
      resolved.set(entry, await target(root, entry.path));
    }
    const source = change.entries.find((e) => e.before);
    const dest = change.entries.find((e) => e.after);
    const original = source && resolved.get(source);
    const output = dest && resolved.get(dest);
    guard();
    const folder = await mkdtemp(
      join(dirname(original ?? output!), ".kernivio-"),
    );
    const backup = join(folder, "before");
    const temp = join(folder, "after");
    let moved = false;
    try {
      if (dest?.after) {
        await writeFile(temp, dest.after.text, {
          flag: "wx",
          mode: dest.after.mode,
        });
        await chmod(temp, dest.after.mode);
      }
      for (const [entry, absolute] of resolved) {
        if ((await target(root, entry.path)) !== absolute)
          throw Error("Scope changed");
      }
      guard();
      if (original && source?.before) {
        // Capture the actual file first. Publishing with link never replaces an intervening file.
        await rename(original, backup);
        moved = true;
        const stat = await lstat(backup);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size !== Buffer.byteLength(source.before.text) ||
          (stat.mode & 0o777) !== source.before.mode
        )
          throw Error("Conflict");
        if (!(await readFile(backup)).equals(Buffer.from(source.before.text)))
          throw Error("Conflict");
      }
      guard();
      if ([...resolved.values()].some((path) => !clean(path)))
        throw Error("Dirty editor");
      if (output) await link(temp, output);
      // Once published, preserve the journal even if cleanup is interrupted.
      if (moved && output) await unlink(backup).catch(() => {});
      else if (moved) await unlink(backup);
      moved = false;
    } catch (error) {
      if (moved && original) {
        // If a concurrent creator wins, preserve the backup for manual recovery.
        await link(backup, original);
        await unlink(backup);
      }
      throw error;
    } finally {
      await unlink(temp).catch(() => {});
      await rmdir(folder).catch(() => {});
    }
  }
  async function deleted(root: number, path: string) {
    try {
      return await absent(await target(root, path));
    } catch {
      return false;
    }
  }
  return { roots, read, target, prepare, commit, deleted };
}
