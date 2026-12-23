import { lstat, open, opendir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import {
  encode,
  nearest,
  normalize,
  type Vector,
  type Embed,
} from "./vectors.js";
export type { Embed } from "./vectors.js";
import { isAbsolute, join, relative, sep } from "node:path";
import ignore from "ignore";
import { eligible, sensitive } from "@kernivio/autocomplete-engine";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function readText(path: string, limit: number) {
  const before = await lstat(path, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > limit ||
    relative(path, await realpath(path)) !== ""
  )
    throw new Error("Unsafe input");
  const file = await open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    if (
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size ||
      stat.nlink !== 1n
    )
      throw new Error("Changed input");
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (
      offset !== bytes.length - 1 ||
      (await file.stat({ bigint: true })).mtimeNs !== stat.mtimeNs
    )
      throw new Error("Changed input");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, offset),
    );
    if (/[\p{Cc}]/u.test(text.replace(/[\r\n\t]/g, "")))
      throw new Error("Binary input");
    return text;
  } finally {
    await file.close();
  }
}

async function rules(dir: string) {
  const path = join(dir, ".gitignore");
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ignore();
    throw error;
  }
  return ignore().add(await readText(path, 65536));
}

// Only the trusted host supplies roots. Candidate names always use forward slashes.
export async function workspaceRoots(paths: readonly string[]) {
  const roots: string[] = [];
  for (const path of paths) {
    if (
      !isAbsolute(path) ||
      !eligible(path) ||
      !(await lstat(path)).isDirectory()
    )
      throw new Error("Invalid workspace root");
    const root = await realpath(path);
    if (
      !eligible(root) ||
      roots.some((other) => inside(other, root) || inside(root, other))
    )
      throw new Error("Invalid or overlapping workspace roots");
    roots.push(root);
  }
  return roots;
}

async function candidate(
  root: string | undefined,
  name: string,
  directory = false,
  resolveOnly = false,
  image = false,
): Promise<string | undefined> {
  const parts = name.split("/");
  if (
    !root ||
    parts.length > 32 ||
    !eligible(name) ||
    parts.some(
      (p) =>
        !p ||
        p.startsWith(".") ||
        /[\\:\p{Cc}]|[. ]$/u.test(p) ||
        /^(?:target|out|generated|__pycache__|venv|bower_components|.*lock\.json)$/i.test(
          p,
        ),
    ) ||
    (!directory &&
      !image &&
      !/\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|cpp|c|h|rb|md|json|html|css)$/i.test(
        name,
      ))
  )
    return;
  try {
    let dir = root;
    const scopes = [];
    for (const [index, part] of parts.entries()) {
      if (
        !(await lstat(dir)).isDirectory() ||
        relative(dir, await realpath(dir)) !== ""
      )
        return;
      scopes.push(await rules(dir));
      const last = !directory && index === parts.length - 1;
      let ignored = false;
      for (const [base, matcher] of scopes.entries()) {
        const result = matcher.test(
          parts.slice(base, index + 1).join("/") + (last ? "" : "/"),
        );
        if (result.ignored) ignored = true;
        else if (result.unignored) ignored = false;
      }
      if (ignored) return;
      dir = join(dir, part);
    }
    if (directory || resolveOnly) return dir;
    const text = await readText(dir, 256 * 1024);
    if (
      !sensitive.test(text) &&
      !/@generated|code generated .*do not edit/i.test(text)
    )
      return text;
    return undefined;
  } catch {
    // Missing, unreadable or changing inputs are never eligible.
    return;
  }
}

export async function workspaceFiles(paths: readonly string[]) {
  const roots = await workspaceRoots(paths);
  return (index: number, name: string) => candidate(roots[index], name);
}

export async function workspacePng(path: string, name: string) {
  const [root] = await workspaceRoots([path]);
  if (
    !/\.png$/i.test(name) ||
    sensitive.test(name) ||
    /[\p{Cf}\p{Cc}]/u.test(name)
  )
    throw Error("Expected PNG");
  const file = await candidate(root, name, false, true, true);
  if (!file) throw Error("Excluded image");
  const before = await lstat(file);
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size > 2097152 ||
    relative(file, await realpath(file)) !== ""
  )
    throw Error("Unsafe image");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size
    )
      throw Error("Changed image");
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (
      bytesRead !== stat.size ||
      (await handle.stat()).mtimeMs !== before.mtimeMs
    )
      throw Error("Changed image");
    return data;
  } finally {
    await handle.close();
  }
}

// A policy-checked name may still be occupied. Callers must enforce exclusive creation.
export async function workspaceTargets(paths: readonly string[]) {
  const roots = await workspaceRoots(paths);
  return (index: number, name: string) =>
    candidate(roots[index], name, false, true);
}

export async function createInventory(paths: readonly string[], limit = 10000) {
  return inventory(paths, limit);
}

async function inventory(
  paths: readonly string[],
  limit: number,
  observe?: (index: number, dir: string, prefix: string) => void,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw new RangeError("Invalid entry limit");
  const roots = await workspaceRoots(paths);
  const states = roots.map(() => ({
    busy: false,
    hashes: new Map<string, string>(),
  }));

  // Omit file to reconcile a whole root after directory or ignore changes.
  async function refresh(index: number, signal: AbortSignal, file?: string) {
    const state = states[index];
    const root = roots[index];
    if (!Number.isInteger(index) || !root || !state || state.busy)
      throw new Error("Invalid or busy root");
    signal.throwIfAborted();
    if (file && /(^|\/)\.gitignore$/i.test(file)) file = undefined;
    state.busy = true;
    try {
      const previous = state.hashes;
      const next =
        file === undefined ? new Map<string, string>() : new Map(previous);
      let visited = 0;
      async function update(name: string) {
        signal.throwIfAborted();
        const text = await candidate(root, name);
        if (text === undefined) next.delete(name);
        else next.set(name, createHash("sha256").update(text).digest("hex"));
        if (next.size > limit) throw new RangeError("Inventory limit exceeded");
      }
      async function walk(dir: string, prefix: string): Promise<void> {
        signal.throwIfAborted();
        if (
          !(await lstat(dir)).isDirectory() ||
          relative(dir, await realpath(dir)) !== ""
        )
          throw new Error("Directory changed");
        observe?.(index, dir, prefix);
        for await (const entry of await opendir(dir)) {
          signal.throwIfAborted();
          if (++visited > limit)
            throw new RangeError("Discovery limit exceeded");
          const name = prefix + entry.name;
          if (entry.isDirectory()) {
            const child = await candidate(root, name, true);
            if (child) await walk(child, name + "/");
          } else if (entry.isFile()) await update(name);
        }
      }
      if (file === undefined) await walk(root, "");
      else await update(file);
      signal.throwIfAborted();
      const changed = [...next.keys()]
        .filter((name) => previous.get(name) !== next.get(name))
        .sort();
      const removed = [...previous.keys()]
        .filter((name) => !next.has(name))
        .sort();
      state.hashes = next;
      return { changed, removed, total: next.size };
    } finally {
      state.busy = false;
    }
  }
  return { refresh };
}

type Delta = Awaited<
  ReturnType<Awaited<ReturnType<typeof createInventory>>["refresh"]>
>;

export async function watchInventory(
  paths: readonly string[],
  signal: AbortSignal,
  publish: (index: number, delta: Delta) => void | Promise<void>,
  failed: (index: number) => void,
) {
  signal.throwIfAborted();
  const lifetime = new AbortController();
  const states = paths.map(() => ({
    handles: new Map<string, FSWatcher>(),
    seen: new Set<string>(),
    pending: undefined as string | null | undefined,
    timer: undefined as NodeJS.Timeout | undefined,
    busy: false,
  }));
  function dispose() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener("abort", dispose);
    for (const state of states) {
      clearTimeout(state.timer);
      for (const handle of state.handles.values()) handle.close();
      state.handles.clear();
    }
  }
  function stop(index: number) {
    if (lifetime.signal.aborted) return;
    dispose();
    failed(index);
  }
  const source = await inventory(paths, 10000, (index, dir, prefix) => {
    lifetime.signal.throwIfAborted();
    const state = states[index]!;
    state.seen.add(dir);
    // A replacement directory can have the same path but a different inode.
    const previous = state.handles.get(dir);
    const handle = watch(dir, (event, name) => {
      if (lifetime.signal.aborted || state.handles.get(dir) !== handle) return;
      const file =
        event === "change" &&
        name &&
        !/[\\/]/.test(name) &&
        name.toLowerCase() !== ".gitignore"
          ? prefix + name
          : null;
      // A second distinct path or any structural event upgrades to a full scan.
      state.pending =
        state.pending === undefined || state.pending === file ? file : null;
      schedule(index);
    });
    handle.on("error", () => {
      if (state.handles.get(dir) !== handle) return;
      if (!prefix) return stop(index);
      handle.close();
      state.handles.delete(dir);
      state.pending = null;
      schedule(index);
    });
    state.handles.set(dir, handle);
    previous?.close();
  });
  function schedule(index: number) {
    const state = states[index]!;
    if (
      state.busy ||
      state.timer ||
      state.pending === undefined ||
      lifetime.signal.aborted
    )
      return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void drain(index).catch(() => stop(index));
    }, 75);
  }
  async function drain(index: number) {
    const state = states[index]!;
    const file = state.pending;
    state.pending = undefined;
    state.busy = true;
    state.seen.clear();
    const delta = await source.refresh(
      index,
      lifetime.signal,
      file ?? undefined,
    );
    lifetime.signal.throwIfAborted();
    if (!file) {
      for (const [dir, handle] of state.handles) {
        if (!state.seen.has(dir)) {
          handle.close();
          state.handles.delete(dir);
        }
      }
    }
    await publish(index, delta);
    lifetime.signal.throwIfAborted();
    state.busy = false;
    schedule(index);
  }
  signal.throwIfAborted();
  signal.addEventListener("abort", dispose, { once: true });
  try {
    for (const index of states.keys()) await drain(index);
    return dispose;
  } catch {
    dispose();
    signal.throwIfAborted();
    throw new Error("Inventory watch startup failed");
  }
}

function terms(text: string, limit: number) {
  const result = new Set<string>();
  const split = text
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
  for (const match of split.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (match[0].length > 64) continue;
    result.add(match[0].toLowerCase());
    if (result.size === limit) break;
  }
  return result;
}

export interface LexicalHit {
  similarity?: number;
  line?: number;
  root: number;
  path: string;
  matches: number;
  score: number;
}

// Half-open UTF-16 offsets in the supplied snapshot, including its original EOLs.
export interface Declaration {
  name: string;
  nameStart: number;
  start: number;
  end: number;
}
export type SymbolProvider = (
  file: { root: number; path: string; text: string },
  signal: AbortSignal,
) => Promise<readonly Declaration[]>;

export interface SymbolHit extends Declaration {
  root: number;
  path: string;
  qualifiedName: string;
}

function declarations(text: string, items: readonly Declaration[]) {
  if (!Array.isArray(items) || items.length > 512) return [];
  const valid: Declaration[] = [];
  for (const item of items) {
    if (!item) continue;
    const { name, nameStart, start, end } = item;
    if (
      typeof name !== "string" ||
      name.length > 128 ||
      !/^[$_\p{L}][$_\p{L}\p{N}\p{M}]*$/u.test(name) ||
      ![start, end, nameStart].every(Number.isSafeInteger) ||
      start < 0 ||
      end > text.length ||
      nameStart < start ||
      nameStart + name.length > end ||
      !text.startsWith(name, nameStart)
    )
      continue;
    valid.push({ name, nameStart, start, end });
  }
  valid.sort((a, b) => a.start - b.start || b.end - a.end);
  const stack: Declaration[] = [];
  const seen = new Set<number>();
  const result = [];
  for (const item of valid) {
    if (seen.has(item.nameStart)) continue;
    while (stack.length && stack[stack.length - 1]!.end <= item.start)
      stack.pop();
    const parent = stack[stack.length - 1];
    if (parent && (item.end > parent.end || item.start <= parent.nameStart))
      continue;
    seen.add(item.nameStart);
    stack.push(item);
    result.push({
      ...item,
      qualifiedName: stack
        .slice(-8)
        .map((d) => d.name)
        .join("."),
    });
  }
  return result;
}

export function reconcileSymbols(
  editor: SymbolProvider,
  parser: SymbolProvider,
): SymbolProvider {
  return async (file, signal) => {
    const unique = new Map<number, Declaration>();
    for (const source of [editor, parser]) {
      signal.throwIfAborted();
      const records = await source(file, signal);
      signal.throwIfAborted();
      for (const item of declarations(file.text, records)) {
        if (!unique.has(item.nameStart) && unique.size < 512)
          unique.set(item.nameStart, item);
      }
    }
    return [...unique.values()];
  };
}

export async function watchLexicalIndex(
  paths: readonly string[],
  signal: AbortSignal,
  failed: (index: number) => void,
  embed?: Embed,
) {
  signal.throwIfAborted();
  const read = await workspaceFiles(paths);
  const documents = new Map<
    string,
    {
      root: number;
      path: string;
      digest: string;
      words: Set<string>;
      vectors: Vector[];
    }
  >();
  const postings = new Map<string, Set<string>>();
  const revisions = new WeakMap<LexicalHit | SymbolHit, string>();
  let size = 0;
  const session = new AbortController();
  function dispose() {
    session.abort();
    signal.removeEventListener("abort", dispose);
    documents.clear();
    postings.clear();
  }
  function remove(id: string) {
    const doc = documents.get(id);
    if (!doc) return;
    for (const word of doc.words) {
      const ids = postings.get(word)!;
      ids.delete(id);
      if (!ids.size) postings.delete(word);
    }
    size -= doc.words.size;
    documents.delete(id);
  }
  async function ingest(root: number, delta: Delta) {
    for (const path of delta.removed) remove(root + ":" + path);
    for (const path of delta.changed) {
      const id = root + ":" + path;
      remove(id);
      const text = await read(root, path);
      session.signal.throwIfAborted();
      if (text === undefined) continue;
      const words = terms(text, 512);
      if (!words.size) continue;
      if (size + words.size > 250000 || documents.size >= 10000)
        throw new RangeError("Lexical capacity exceeded");
      const digest = createHash("sha256").update(text).digest("hex");
      const vectors = embed ? await encode(text, embed, session.signal) : [];
      session.signal.throwIfAborted();
      documents.set(id, { root, path, digest, words, vectors });
      size += words.size;
      for (const word of words) {
        let ids = postings.get(word);
        if (!ids) postings.set(word, (ids = new Set()));
        ids.add(id);
      }
    }
  }
  signal.throwIfAborted();
  signal.addEventListener("abort", dispose, { once: true });
  try {
    await watchInventory(paths, session.signal, ingest, (index) => {
      dispose();
      failed(index);
    });
  } catch (error) {
    dispose();
    throw error;
  }
  async function* verified(query: string, limit: number, hybrid = true) {
    session.signal.throwIfAborted();
    if (
      query.length > 512 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 20
    )
      throw new RangeError("Invalid search bounds");
    const keywords = terms(query, 16);
    if (!keywords.size) return;
    let vector: Float32Array | undefined;
    if (embed && hybrid) {
      if (sensitive.test(query) || Buffer.byteLength(query) > 240)
        throw new RangeError("Unsafe or oversized embedding query");
      const result = await embed([query], session.signal);
      session.signal.throwIfAborted();
      vector = normalize(result[0]!);
    }
    const scores = new Map<string, LexicalHit>();
    for (const word of keywords) {
      const ids = postings.get(word);
      if (!ids) continue;
      const weight = Math.log(1 + documents.size / ids.size);
      for (const id of ids) {
        const { root, path } = documents.get(id)!;
        const hit = scores.get(id) ?? { root, path, matches: 0, score: 0 };
        hit.matches++;
        hit.score += weight;
        scores.set(id, hit);
      }
    }
    if (vector) {
      for (const [id, doc] of documents) {
        const { similarity, line } = nearest(doc.vectors, vector);
        const hit = scores.get(id) ?? {
          root: doc.root,
          path: doc.path,
          matches: 0,
          score: 0,
        };
        if (!hit.matches && similarity < 0.2) continue;
        scores.set(id, {
          ...hit,
          similarity,
          line,
          score:
            0.6 * Math.max(0, similarity) + (0.4 * hit.matches) / keywords.size,
        });
      }
    }
    const ranked = [...scores.values()].sort(
      (a, b) =>
        (vector ? b.score - a.score : 0) ||
        b.matches - a.matches ||
        b.score - a.score ||
        a.root - b.root ||
        a.path.localeCompare(b.path),
    );
    const candidates = ranked.slice(0, limit * 2).map((hit) => {
      const id = hit.root + ":" + hit.path;
      return { id, hit, doc: documents.get(id) };
    });
    for (const { id, hit, doc } of candidates) {
      if (!doc) continue;
      const text = await read(hit.root, hit.path);
      session.signal.throwIfAborted();
      if (
        text !== undefined &&
        documents.get(id) === doc &&
        createHash("sha256").update(text).digest("hex") === doc.digest
      )
        yield { hit, text, doc, id };
    }
  }
  async function search(query: string, limit = 10): Promise<LexicalHit[]> {
    const hits: LexicalHit[] = [];
    for await (const { hit, doc } of verified(query, limit)) {
      revisions.set(hit, doc.digest);
      hits.push(hit);
      if (hits.length === limit) break;
    }
    return hits;
  }
  // The caller reserves prompt and message overhead before supplying this budget.
  async function excerpts(query: string, budget: number, limit = 4) {
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > 1536)
      throw new RangeError("Invalid excerpt budget");
    const records: string[] = [];
    let remaining = budget;
    const keywords = terms(query.slice(0, 512), 16);
    for await (const { hit, text } of verified(query, limit)) {
      const available = remaining - (records.length ? 1 : 0);
      if (available <= 0) break;
      const record = selectExcerpt(hit, text, keywords, available);
      if (!record) continue;
      records.push(record);
      remaining = available - Buffer.byteLength(record);
      if (records.length === limit || !remaining) break;
    }
    session.signal.throwIfAborted();
    return records.join("\n");
  }
  async function symbols(
    query: string,
    provider: SymbolProvider,
    limit = 10,
  ): Promise<SymbolHit[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20)
      throw new RangeError("Invalid symbol limit");
    const wanted = terms(query.slice(0, 512), 16);
    const exact = query.slice(0, 512).trim().toLowerCase();
    const checks = new Map<string, () => Promise<boolean>>();
    const count = (value: string) =>
      [...terms(value, 128)].filter((word) => wanted.has(word)).length;
    const ranked: {
      id: string;
      hit: SymbolHit;
      matches: number;
      exact: number;
      local: number;
    }[] = [];
    for await (const { hit, text, doc, id } of verified(query, 10, false)) {
      const { root, path } = hit;
      const items = await provider({ root, path, text }, session.signal);
      session.signal.throwIfAborted();
      const entries = declarations(text, items);
      if (!entries.length) continue;
      checks.set(id, async () => {
        const current = await read(root, path);
        session.signal.throwIfAborted();
        return (
          documents.get(id) === doc &&
          current !== undefined &&
          createHash("sha256").update(current).digest("hex") === doc.digest
        );
      });
      for (const entry of entries) {
        const local = count(entry.name);
        if (!local) continue;
        const symbol = { root, path, ...entry };
        revisions.set(symbol, doc.digest);
        ranked.push({
          id,
          hit: symbol,
          matches: count(entry.qualifiedName),
          local,
          exact: Number(
            entry.qualifiedName.toLowerCase() === exact ||
              entry.name.toLowerCase() === exact,
          ),
        });
      }
    }
    session.signal.throwIfAborted();
    ranked.sort(
      (a, b) => b.exact - a.exact || b.matches - a.matches || b.local - a.local,
    );
    const verifiedFiles = new Map<string, boolean>();
    const results: SymbolHit[] = [];
    for (const { id, hit } of ranked) {
      if (!verifiedFiles.has(id))
        verifiedFiles.set(id, await checks.get(id)!());
      if (verifiedFiles.get(id)) results.push(hit);
      if (results.length === limit) break;
    }
    return results;
  }
  return {
    search,
    excerpts,
    symbols,
    dispose,
    revision: (hit: LexicalHit | SymbolHit) => revisions.get(hit),
  };
}

export function matchingLine(text: string, query: string) {
  const keywords = terms(query, 16);
  let best = 1,
    coverage = 0;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line) continue;
    let matches = 0;
    for (const word of terms(line, 512)) if (keywords.has(word)) matches++;
    if (matches > coverage) {
      best = i + 1;
      coverage = matches;
      if (matches === keywords.size) break;
    }
  }
  return best;
}

function selectExcerpt(
  hit: LexicalHit,
  text: string,
  keywords: Set<string>,
  available: number,
) {
  const lines = text.split(/\r?\n/);
  const encode = (start: number, end: number) =>
    JSON.stringify({
      root: hit.root,
      path: hit.path,
      start: start + 1,
      end: end + 1,
      text: lines.slice(start, end + 1).join("\n"),
    });
  let best = -1;
  let coverage = 0;
  for (const [index, line] of lines.entries()) {
    if (!line || line.length > available) continue;
    let matches = 0;
    for (const word of terms(line, 512)) if (keywords.has(word)) matches++;
    if (
      matches <= coverage ||
      Buffer.byteLength(encode(index, index)) > available
    )
      continue;
    best = index;
    coverage = matches;
    if (coverage === keywords.size) break;
  }
  if (
    best < 0 &&
    hit.line !== undefined &&
    Buffer.byteLength(encode(hit.line - 1, hit.line - 1)) <= available
  )
    best = hit.line - 1;
  if (best < 0) return;
  let start = best,
    end = best;
  if (best > 0 && Buffer.byteLength(encode(best - 1, end)) <= available)
    start--;
  if (
    best + 1 < lines.length &&
    lines[best + 1] !== "" &&
    Buffer.byteLength(encode(start, best + 1)) <= available
  )
    end++;
  return encode(start, end);
}
