import { it, expect, vi } from "vitest";
import {
  Autocomplete,
  prepare,
  clean,
  eligible,
  percentiles,
  type Request,
} from "../packages/autocomplete-engine/src/index";
import { Ollama, registry } from "../packages/inference-core/src/index";
const context = {
  before: "function f(x) {\n return ",
  after: ";\n}",
  language: "javascript",
  header: "",
  multiline: false,
};
const signal = new AbortController().signal;
const request = (fill = async () => "x;"): Request => ({
  document: "a",
  version: 1,
  offset: 4,
  delayMs: 0,
  context,
  current: () => true,
  resolve: async () => ({ digest: "test", fill }),
});
it.each([
  "C:\\work\\.env.local",
  "/project/.ssh/config",
  "/repo/node_modules/mod/a.ts",
  "/secrets.json",
  "C:/d/t.key",
  "//machine/shared/file",
  "dist/main.js",
])("excludes %s", (p) => expect(eligible(p)).toBe(false));
it("keeps a bounded UTF-8 window with imports, symbols and exact cursor edges", () => {
  const c = prepare({
    ...context,
    before: "function helper() {}\n" + "🌱".repeat(300) + "\nreturn ",
    after: ";\n" + "漢".repeat(500),
    header: 'import {x} from "m";',
  })!;
  expect(c.prefix).toContain("import {x}");
  expect(c.prefix).toContain("function helper");
  expect(c.prefix.endsWith("return ")).toBe(true);
  expect(c.suffix.startsWith(";\n")).toBe(true);
  expect(Buffer.byteLength(c.prefix + c.suffix)).toBeLessThanOrEqual(1856);
  expect(c.prefix + c.suffix).not.toContain("\ufffd");
});
it.each(["before", "after", "header"])(
  "suppresses sensitive %s before model lookup",
  async (field) => {
    const resolve = vi.fn();
    await new Autocomplete().suggest(
      {
        ...request(),
        resolve,
        context: { ...context, [field]: 'const api_key = "fixture"' },
      },
      signal,
    );
    expect(resolve).not.toHaveBeenCalled();
  },
);
it("trims duplicated suffix and refuses control tokens and fenced answers", () => {
  const fill = prepare(context)!;
  expect(clean("x;\n}\nmore", fill)).toBe("x");
  expect(clean("foo\nbar;\n}", { ...fill, multiline: true })).toBe("foo\nbar");
  expect(clean("<|fim_middle|>x", fill)).toBeUndefined();
  expect(clean(String.fromCharCode(96).repeat(3) + "js", fill)).toBeUndefined();
  expect(clean('password = "example"', fill)).toBeUndefined();
});
it("debounces and aborts old requests", async () => {
  const engine = new Autocomplete();
  const resolve = vi.fn();
  const first = engine.suggest({ ...request(), resolve, delayMs: 200 }, signal);
  expect(await engine.suggest(request(), signal)).toBe("x");
  expect(await first).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
});
it("rejects late results from an uncooperative provider after edits", async () => {
  let current = true;
  const engine = new Autocomplete();
  const stale = await engine.suggest(
    {
      ...request(async () => {
        current = false;
        return "wrong";
      }),
      current: () => current,
    },
    signal,
  );
  expect(stale).toBeUndefined();
  expect(await engine.suggest(request(), signal)).toBe("x");
});
it("checks cancellation after dispatch and never caches cancelled results", async () => {
  const engine = new Autocomplete();
  const controller = new AbortController();
  const result = await engine.suggest(
    request(async () => {
      controller.abort();
      return "old";
    }),
    controller.signal,
  );
  expect(result).toBeUndefined();
  expect(await engine.suggest(request(), signal)).toBe("x");
});
it("isolates cached responses by document, version, position, model and settings", async () => {
  const engine = new Autocomplete();
  const fill = vi.fn(async () => "x;");
  const r = request(fill);
  await engine.suggest(r, signal);
  await engine.suggest(r, signal);
  expect(fill).toHaveBeenCalledTimes(1);
  for (const delta of [
    { document: "b" },
    { version: 2 },
    { offset: 5 },
    { resolve: async () => ({ digest: "other", fill }) },
    { context: { ...context, multiline: true } },
  ])
    await engine.suggest({ ...r, ...delta }, signal);
  expect(fill).toHaveBeenCalledTimes(6);
  engine.clear();
  await engine.suggest(r, signal);
  expect(fill).toHaveBeenCalledTimes(7);
});
it("uses nearest-rank latency and reports no data honestly", () => {
  expect(percentiles([])).toEqual({ count: 0, p50: null, p95: null });
  expect(percentiles(Array.from({ length: 20 }, (_, i) => 20 - i))).toEqual({
    count: 20,
    p50: 10,
    p95: 19,
  });
});
it("requires insertion support before sending source", async () => {
  const model = registry[0]!;
  const mock = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
    String(url).endsWith("tags")
      ? Response.json({ models: [model] })
      : Response.json({ capabilities: ["completion"] }),
  );
  await expect(
    new Ollama(mock).infill(model, prepare(context)!, signal),
  ).rejects.toThrow(/insertion/);
  expect(mock).toHaveBeenCalledTimes(2);
});
it("passes prefix and suffix to a verified model with bounded decoding", async () => {
  const model = registry[0]!;
  const fill = prepare(context)!;
  const provider = new Ollama(async (url, options) => {
    if (String(url).endsWith("tags")) return Response.json({ models: [model] });
    if (String(url).endsWith("show"))
      return Response.json({ capabilities: ["insert"] });
    expect(String(url)).toBe("http://127.0.0.1:11434/api/generate");
    expect(JSON.parse(String(options?.body))).toMatchObject({
      prompt: fill.prefix,
      suffix: fill.suffix,
      options: { num_ctx: 2048, num_predict: 40 },
    });
    return Response.json({ response: "x", done: true });
  });
  expect(await provider.infill(model, fill, signal)).toBe("x");
});

it("keeps single-character suffixes from leaking extra statements", () => {
  const fill = { ...prepare(context)!, multiline: true };
  expect(clean(" x;\nnext()", fill)).toBe("x");
  expect(clean("x\u202e", fill)).toBeUndefined();
});
it("expires suggestions after 30 seconds", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const engine = new Autocomplete();
    const fill = vi.fn(async () => "x");
    const r = request(fill);
    await engine.suggest(r, signal);
    now.mockReturnValue(30101);
    await engine.suggest(r, signal);
    expect(fill).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});
it("does not dispatch oversized input or control delimiters", async () => {
  const http = vi.fn();
  const provider = new Ollama(http);
  for (const prefix of ["a".repeat(1857), "<|fim_suffix|>"]) {
    await expect(
      provider.infill(
        registry[0]!,
        { prefix, suffix: "", multiline: false },
        signal,
      ),
    ).rejects.toThrow(/oversized/);
  }
  expect(http).not.toHaveBeenCalled();
});
