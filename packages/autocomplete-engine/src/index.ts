import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export interface Context {
  language: string;
  before: string;
  after: string;
  header: string;
  multiline: boolean;
}
export interface Fill {
  prefix: string;
  suffix: string;
  multiline: boolean;
}
export function identifierChange(before: string, after: string) {
  if (before === after || !before || !after) return;
  let i = 0,
    j = before.length,
    k = after.length;
  while (i < Math.min(j, k) && before[i] === after[i]) i++;
  const word = /[\p{ID_Continue}$]/u;
  while (i && word.test(before[i - 1]!)) i--;
  while (j > i && k > i && before[j - 1] === after[k - 1]) {
    j--;
    k--;
  }
  while (j < before.length && word.test(before[j]!)) {
    j++;
    k++;
  }
  const from = before.slice(i, j),
    to = after.slice(i, k);
  if ([from, to].every((s) => /^[a-zA-Z_$][\w$]{0,79}$/.test(s)) && from !== to)
    return { from, to, end: k };
  return undefined;
}
export function nextIdentifier(text: string, from: string, after: number) {
  let first: number | undefined;
  for (const match of text.matchAll(/[\p{ID_Continue}$]+/gu)) {
    if (match[0] !== from) continue;
    if (match.index >= after) return match.index;
    first ??= match.index;
  }
  return first;
}
export function eligible(path: string) {
  const normalized = path.replaceAll("\\", "/");
  return (
    !normalized.startsWith("//") &&
    !/(?:^|\/)(?:\.git|\.ssh|\.aws|\.gnupg|node_modules|vendor|dist|build|coverage|\.smoke|\.bootstrap|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519)|credentials(?:\..*)?|secrets?(?:\..*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|jks|lock|map|svg|generated\.\w+|min\.\w+)$/i.test(
      normalized,
    )
  );
}
export const sensitive =
  /\0|<\||-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|authorization)["']?\s*[:=]|bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA)[a-zA-Z0-9_-]{12,}|:\/\/[^/\s:]+:[^/\s]+@/i;
function clip(text: string, limit: number, tail: boolean) {
  const chars = Array.from(text);
  if (tail) chars.reverse();
  let size = 0;
  const kept = [];
  for (const c of chars) {
    size += Buffer.byteLength(c);
    if (size > limit) break;
    kept.push(c);
  }
  return (tail ? kept.reverse() : kept).join("");
}
export function prepare(c: Context): Fill | undefined {
  if (
    !/^[\w.+#-]{1,48}$/.test(c.language) ||
    !c.before.trim() ||
    sensitive.test(c.before) ||
    sensitive.test(c.after) ||
    sensitive.test(c.header)
  )
    return;
  const prefix = clip(c.before.replaceAll("\r\n", "\n"), 1024, true);
  const suffix = clip(c.after.replaceAll("\r\n", "\n"), 448, false);
  const comment = /^(python|ruby|shellscript|r|perl|yaml)$/.test(c.language)
    ? "#"
    : /^(sql|lua|haskell)$/.test(c.language)
      ? "--"
      : "//";
  const declarations = (c.header + "\n" + c.before)
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^\s*(?:import |from |use |using |(?:export )?(?:async )?(?:function|class|interface|type|def|fn|struct) |(?:const|let|var) \w+ = require\()/.test(
          line,
        ) &&
        !prefix.includes(line) &&
        line.length < 180,
    );
  const hints = clip(
    [...new Set(declarations)].slice(-6).join("\n"),
    256,
    true,
  );
  return {
    prefix:
      comment +
      " Language: " +
      c.language +
      "\n" +
      (hints ? hints + "\n" : "") +
      prefix,
    suffix,
    multiline: c.multiline,
  };
}
export function clean(text: string, fill: Fill) {
  let output = text.replaceAll("\r\n", "\n");
  if (/[\u202a-\u202e\u2066-\u2069]/u.test(output)) return;
  if (!fill.multiline) output = output.split("\n")[0] ?? "";
  const boundary = fill.suffix.match(/^(?:[^\n]+|\n[^\n]+)/)?.[0];
  if (
    boundary &&
    boundary.trim() &&
    (boundary.length >= 2 || /^[;]$/.test(boundary))
  ) {
    const index = output.indexOf(boundary);
    if (index >= 0) output = output.slice(0, index);
  }
  output = output.trimEnd();
  if (
    fill.prefix.endsWith(" ") &&
    !fill.prefix.endsWith("\n ") &&
    output.startsWith(" ") &&
    /\S/.test(fill.prefix.split("\n").at(-1) ?? "")
  )
    output = output.trimStart();
  for (let n = Math.min(fill.suffix.length, output.length); n > 0; n--) {
    if (
      output.endsWith(fill.suffix.slice(0, n)) &&
      (n > 1 || !/[a-zA-Z0-9_$]/.test(fill.suffix[0] ?? ""))
    ) {
      output = output.slice(0, -n);
      break;
    }
  }
  if (
    !output.trim() ||
    sensitive.test(output) ||
    output.includes("~~~") ||
    output.includes(String.fromCharCode(96).repeat(3)) ||
    output.length > 2048 ||
    output.split("\n").length > 10
  )
    return;
  return output;
}
export interface Request {
  document: string;
  version: number;
  offset: number;
  context: Context;
  delayMs: number;
  current: () => boolean;
  resolve: (
    signal: AbortSignal,
    input: Fill,
  ) => Promise<{
    digest: string;
    fill: (input: Fill, signal: AbortSignal) => Promise<string>;
  }>;
}
export class Autocomplete {
  private pending: AbortController | undefined;
  private readonly cache = new Map<
    string,
    { value: string; expires: number }
  >();
  cancel() {
    this.pending?.abort();
  }
  clear() {
    this.cancel();
    this.cache.clear();
  }
  async suggest(request: Request, external: AbortSignal) {
    this.cancel();
    const controller = new AbortController();
    this.pending = controller;
    const signal = AbortSignal.any([
      external,
      controller.signal,
      AbortSignal.timeout(12000),
    ]);
    const valid = () => !signal.aborted && request.current();
    try {
      const input = prepare(request.context);
      if (!input || !valid()) return;
      if (request.delayMs) await delay(request.delayMs, undefined, { signal });
      if (!valid()) return;
      const model = await request.resolve(signal, input);
      if (!valid()) return;
      const key = createHash("sha256")
        .update(
          JSON.stringify([
            request.document,
            request.version,
            request.offset,
            model.digest,
            input,
          ]),
        )
        .digest("hex");
      const hit = this.cache.get(key);
      if (hit && hit.expires > Date.now()) return hit.value;
      const result = await model.fill(input, signal);
      if (!valid()) return;
      const value = clean(result, input);
      if (value) {
        if (this.cache.size >= 32) {
          const oldest = this.cache.keys().next().value;
          if (oldest) this.cache.delete(oldest);
        }
        this.cache.set(key, { value, expires: Date.now() + 30000 });
      }
      return value;
    } catch (err) {
      if (!signal.aborted) throw err;
      return;
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
export function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
  return { count: sorted.length, p50: rank(0.5), p95: rank(0.95) };
}
