import { mkdtemp, mkdir, writeFile, symlink, link, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { rename } from "node:fs/promises";
import ts from "typescript";
import { typescriptDeclarations } from "../packages/codebase-indexer/src/tree-sitter";
import {
  type SymbolProvider,
  type Declaration,
  reconcileSymbols,
  watchInventory,
  watchLexicalIndex,
} from "../packages/codebase-indexer/src/index";
import {
  createInventory,
  workspaceFiles,
} from "../packages/codebase-indexer/src/index";

let base: string, a: string, b: string;
it("merges verified declarations with editor precedence and parser fallback", async () => {
  const file = {
    path: "test.ts",
    root: 0,
    text: "export class Store { load() {} }",
  };
  const editor: SymbolProvider = async () => [
    { name: "Store", nameStart: 13, start: 0, end: file.text.length },
  ];
  const signal = new AbortController().signal;
  const both = await reconcileSymbols(editor, typescriptDeclarations)(
    file,
    signal,
  );
  expect(both.map((d) => [d.name, d.start])).toEqual([
    ["Store", 0],
    ["load", 21],
  ]);
  expect(
    await reconcileSymbols(async () => [], typescriptDeclarations)(
      file,
      signal,
    ),
  ).toHaveLength(2);
  await expect(
    reconcileSymbols(editor, typescriptDeclarations)(file, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
});
it("bounds multibyte embedding samples, excludes sensitive data and rejects invalid vectors", async () => {
  const root = join(base, "vectors");
  await mkdir(root);
  await writeFile(
    join(root, "valid.ts"),
    ("const sample = '" + "🌱".repeat(150) + "';\n").repeat(12),
  );
  await writeFile(join(root, "private.ts"), "token = blocked");
  const signal = new AbortController().signal;
  const batches: string[][] = [];
  const index = await watchLexicalIndex(
    [root],
    signal,
    vi.fn(),
    async (input) => {
      batches.push([...input]);
      return input.map(() => Array(384).fill(1));
    },
  );
  try {
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(4);
    expect(
      batches[0].every((s) => Buffer.byteLength(s) <= 240 && !s.includes("�")),
    ).toBe(true);
    expect((await index.search("unrelated"))[0]).toMatchObject({
      matches: 0,
      path: "valid.ts",
    });
    await expect(index.search("token = blocked")).rejects.toThrow();
    expect(batches).toHaveLength(2);
  } finally {
    index.dispose();
  }
  for (const vector of [Array(384).fill(0), [1], Array(384).fill(NaN)]) {
    await expect(
      watchLexicalIndex([root], signal, vi.fn(), async (input) =>
        input.map(() => vector),
      ),
    ).rejects.toThrow();
  }
});
it("ranks real Tree-sitter methods with UTF-16 positions and CRLF", async () => {
  const root = join(base, "wasm");
  await mkdir(root);
  const text =
    "// 🌱漢字\r\nclass Users { save() {} }\r\nclass Orders { save() {} }";
  const path = "service.ts";
  await writeFile(join(root, path), text);
  const controller = new AbortController();
  const { signal } = controller;
  const index = await watchLexicalIndex([root], signal, vi.fn());
  try {
    const hits = await index.symbols("Orders.save", typescriptDeclarations);
    expect(hits.map((hit) => hit.qualifiedName)).toEqual([
      "Orders.save",
      "Users.save",
      "Orders",
    ]);
    expect(hits[0].nameStart).toBe(text.lastIndexOf("save"));
    expect(text.slice(hits[0].start, hits[0].end)).toBe("save() {}");
    const file = { root: 0, path, text };
    const parse = (input: string) =>
      typescriptDeclarations({ ...file, text: input }, signal);
    expect(await parse("class Broken {")).toEqual([]);
    expect(await parse("const x=1;\n".repeat(513))).toEqual([]);
    expect(await parse("🌱".repeat(65537))).toEqual([]);
    expect(
      await typescriptDeclarations({ ...file, path: "service.tsx" }, signal),
    ).toEqual([]);
    expect(
      (await parse("interface Café { calcul(): void }")).map((d) => d.name),
    ).toEqual(["Café", "calcul"]);
    controller.abort();
    await expect(parse(text)).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    index.dispose();
  }
});
const typescriptSymbols: SymbolProvider = async ({ path, text }) => {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const records: Declaration[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isClassDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      records.push({
        name: node.name.text,
        nameStart: node.name.getStart(source),
        start: node.getStart(source),
        end: node.end,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return records.reverse();
};

it("ranks real nested TypeScript declarations and keeps duplicate names distinct", async () => {
  const roots = [join(base, "classes"), join(base, "more-classes")];
  for (const [index, root] of roots.entries()) {
    await mkdir(root);
    const owner = index ? "Orders" : "Users";
    await writeFile(
      join(root, "service.ts"),
      "// 🌱\r\nclass " + owner + " {\r\n save() {}\r\n saveLater() {}\r\n}",
    );
  }
  const { symbols, dispose } = await watchLexicalIndex(
    roots,
    new AbortController().signal,
    vi.fn(),
  );
  try {
    const hits = await symbols("save", typescriptSymbols, 2);
    expect(hits.map((hit) => [hit.root, hit.qualifiedName])).toEqual([
      [0, "Users.save"],
      [1, "Orders.save"],
    ]);
    const [best] = await symbols("Orders.save", typescriptSymbols, 1);
    expect(best).toMatchObject({
      root: 1,
      path: "service.ts",
      qualifiedName: "Orders.save",
      nameStart: "// 🌱\r\nclass Orders {\r\n ".length,
    });
    expect(
      (await symbols("users save later", typescriptSymbols, 1))[0]
        .qualifiedName,
    ).toBe("Users.saveLater");
    await expect(symbols("save", typescriptSymbols, 0)).rejects.toThrow(
      RangeError,
    );
    const afterEdit = await symbols("save", async (file, signal) => {
      if (file.root === 1)
        await writeFile(join(roots[0], "service.ts"), "class Changed {}");
      return typescriptSymbols(file, signal);
    });
    expect(afterEdit.map((hit) => hit.qualifiedName)).toEqual([
      "Orders.save",
      "Orders.saveLater",
    ]);
  } finally {
    dispose();
  }
});

it("rejects invalid declarations and files changed during extraction", async () => {
  const root = join(base, "symbol-races");
  await mkdir(root);
  const file = join(root, "main.ts");
  await writeFile(file, "function locate() {}");
  const controller = new AbortController();
  const { symbols, dispose } = await watchLexicalIndex(
    [root],
    controller.signal,
    vi.fn(),
  );
  try {
    const valid = { name: "locate", nameStart: 9, start: 0, end: 20 };
    expect(
      await symbols("locate", async () => [
        { ...valid, end: 999 },
        { ...valid, start: -1 },
        { ...valid, nameStart: 0 },
        { ...valid, name: "locate\n" },
      ]),
    ).toEqual([]);
    expect(await symbols("locate", async () => Array(513).fill(valid))).toEqual(
      [],
    );
    expect(await symbols("locate", async () => [valid, valid])).toHaveLength(1);
    expect(
      await symbols("locate", async () => {
        await writeFile(file, "function other() {}");
        return [valid];
      }),
    ).toEqual([]);
    controller.abort();
    await expect(symbols("locate", typescriptSymbols)).rejects.toMatchObject({
      name: "AbortError",
    });
  } finally {
    dispose();
  }
});
it("budgets serialized UTF-8 excerpts with line references across roots", async () => {
  const roots = [join(base, "first"), join(base, "second")];
  const line = 'const renderBadge = "🌿";';
  for (const root of roots) {
    await mkdir(root);
    await writeFile(
      join(root, "view.ts"),
      ["// render", "// before", line, "// after", "// unrelated"].join("\r\n"),
    );
  }
  const controller = new AbortController();
  const failed = vi.fn();
  const { excerpts, dispose } = await watchLexicalIndex(
    roots,
    controller.signal,
    failed,
  );
  try {
    const query = "render badge";
    const expected = [0, 1]
      .map((root) =>
        JSON.stringify({
          root,
          path: "view.ts",
          start: 2,
          end: 4,
          text: ["// before", line, "// after"].join("\n"),
        }),
      )
      .join("\n");
    const bytes = Buffer.byteLength(expected);
    expect(await excerpts(query, bytes)).toBe(expected);
    expect(Buffer.byteLength(await excerpts(query, bytes - 1))).toBeLessThan(
      bytes,
    );
    const single = JSON.stringify({
      root: 0,
      path: "view.ts",
      start: 3,
      end: 3,
      text: line,
    });
    expect(await excerpts("badge", Buffer.byteLength(single))).toBe(single);
    expect(await excerpts("badge", Buffer.byteLength(single) - 1)).toBe("");
    expect(await excerpts(query, 0)).toBe("");
    await expect(excerpts(query, 1537)).rejects.toThrow(RangeError);
    await writeFile(join(roots[0], "view.ts"), "token = renderBadge");
    await writeFile(join(roots[1], ".gitignore"), "view.ts");
    expect(await excerpts(query, bytes)).toBe("");
    controller.abort();
    await expect(excerpts(query, bytes)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(failed).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
it("ranks code identifiers across roots and removes stale or excluded matches", async () => {
  const roots = [join(base, "payments"), join(base, "users")];
  for (const root of roots) await mkdir(root);
  const file = join(roots[0], "service.ts");
  await writeFile(file, "function refundInvoice42() {}");
  await writeFile(
    join(roots[0], "alternate.ts"),
    "function printReceipt12() {}",
  );
  await writeFile(join(roots[0], "misc.ts"), "const invoice = 1");
  await writeFile(
    join(roots[1], "service.ts"),
    "function parse_HTTPResponse() {}",
  );
  await writeFile(join(roots[1], "private.ts"), "password = hiddenMarker");
  const controller = new AbortController();
  const failed = vi.fn();
  const { search, dispose } = await watchLexicalIndex(
    roots,
    controller.signal,
    failed,
  );
  try {
    expect((await search("refund 42", 1))[0]).toMatchObject({
      path: "service.ts",
      matches: 2,
    });
    expect(await search("INVOICE refund", 1)).toEqual([
      { root: 0, path: "service.ts", matches: 2, score: expect.any(Number) },
    ]);
    expect((await search("parse http response"))[0]).toMatchObject({
      root: 1,
      path: "service.ts",
      matches: 3,
    });
    expect((await search("invoice parse"))[0]).toMatchObject({ root: 1 });
    expect(await search("hiddenMarker")).toEqual([]);
    await expect(search("invoice", 21)).rejects.toThrow(RangeError);
    await expect(search("x".repeat(513))).rejects.toThrow(RangeError);
    await writeFile(file, "function cancelPayment() {}");
    expect(await search("refund")).toEqual([]);
    await vi.waitFor(
      async () => expect(await search("cancel_payment")).toHaveLength(1),
      { timeout: 3000 },
    );
    await writeFile(file, "token = cancelPayment");
    expect(await search("cancel")).toEqual([]);
    await writeFile(join(roots[1], ".gitignore"), "service.ts");
    expect(await search("parse")).toEqual([]);
    await rm(join(roots[0], "misc.ts"));
    expect(await search("invoice")).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
    controller.abort();
    await expect(search("invoice")).rejects.toMatchObject({
      name: "AbortError",
    });
  } finally {
    dispose();
  }
}, 10000);
it("watches nested changes, renames, ignore updates and disposal", async () => {
  const dir = join(base, "live");
  await mkdir(dir);
  const controller = new AbortController();
  const events: string[] = [];
  const failed = vi.fn();
  const dispose = await watchInventory(
    [dir, a],
    controller.signal,
    (i, d) => {
      for (const name of d.changed) events.push(i + "+" + name);
      for (const name of d.removed) events.push(i + "-" + name);
    },
    failed,
  );
  const wait = (event: string) =>
    vi.waitFor(() => expect(events).toContain(event), { timeout: 3000 });
  try {
    expect(events).toEqual(["1+src/keep.ts"]);
    const folder = join(dir, "src");
    await mkdir(folder);
    const file = join(folder, "x.ts");
    await writeFile(file, "first");
    await wait("0+src/x.ts");
    events.length = 0;
    await writeFile(file, "second");
    await writeFile(file, "third");
    await wait("0+src/x.ts");
    await rename(file, join(folder, "y.ts"));
    await wait("0-src/x.ts");
    await wait("0+src/y.ts");
    await writeFile(join(dir, ".gitignore"), "src/");
    await wait("0-src/y.ts");
    events.length = 0;
    await writeFile(join(dir, ".gitignore"), "");
    await wait("0+src/y.ts");
    await rename(folder, join(base, "old-src"));
    await mkdir(folder);
    await writeFile(file, "replacement");
    await wait("0+src/x.ts");
    events.length = 0;
    await writeFile(file, "updated");
    await wait("0+src/x.ts");
    controller.abort();
    events.length = 0;
    await writeFile(file, "after");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
}, 15000);
it("reconciles isolated roots, edits, exclusions and deleted files", async () => {
  const dir = join(base, "inventory");
  await mkdir(dir);
  const path = join(dir, "same.ts");
  await writeFile(path, "one");
  await writeFile(join(dir, "other.ts"), "two");
  await writeFile(join(dir, "private.ts"), "token = value");
  await symlink(a, join(dir, "escape"), "junction");
  const { refresh } = await createInventory([dir, a]);
  const { signal } = new AbortController();
  expect(await refresh(0, signal)).toEqual({
    changed: ["other.ts", "same.ts"],
    removed: [],
    total: 2,
  });
  expect((await refresh(1, signal)).changed).toEqual(["src/keep.ts"]);
  await writeFile(path, "two");
  await writeFile(join(dir, "other.ts"), "edited");
  expect((await refresh(0, signal, "same.ts")).changed).toEqual(["same.ts"]);
  expect((await refresh(0, signal)).changed).toEqual(["other.ts"]);
  await writeFile(join(dir, ".gitignore"), "other.ts");
  expect((await refresh(0, signal, ".gitignore")).removed).toEqual([
    "other.ts",
  ]);
  await rm(path);
  expect(await refresh(0, signal, "same.ts")).toEqual({
    changed: [],
    removed: ["same.ts"],
    total: 0,
  });
  expect((await refresh(1, signal)).changed).toEqual([]);
});

it("preserves the last inventory when interrupted or over budget", async () => {
  const dir = join(base, "bounded");
  await mkdir(dir);
  await writeFile(join(dir, "x.ts"), "x");
  const { refresh } = await createInventory([dir], 1);
  const controller = new AbortController();
  const pending = refresh(0, controller.signal);
  await expect(refresh(0, controller.signal)).rejects.toThrow("busy");
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const { signal } = new AbortController();
  expect((await refresh(0, signal)).changed).toEqual(["x.ts"]);
  await writeFile(join(dir, "y.ts"), "y");
  await expect(refresh(0, signal)).rejects.toThrow("limit");
  await rm(join(dir, "y.ts"));
  expect(await refresh(0, signal)).toEqual({
    changed: [],
    removed: [],
    total: 1,
  });
});
let read: Awaited<ReturnType<typeof workspaceFiles>>;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "kernivio-"));
  a = join(base, "one");
  b = join(base, "two");
  for (const root of [a, b]) {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "same.ts"), "example");
  }
  await writeFile(
    join(a, ".gitignore"),
    "*.ts\n!src/same.ts\n/src/same.ts\nblocked/\n!blocked/file.ts\n!secrets.json",
  );
  await writeFile(join(a, "src", ".gitignore"), "!keep.ts");
  await writeFile(join(a, "src", "keep.ts"), "keep");
  await mkdir(join(a, "blocked"));
  await writeFile(join(a, "blocked", "file.ts"), "blocked");
  read = await workspaceFiles([a, b]);
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

it("isolates nested rules and prunes ignored parents", async () => {
  expect(await read(0, "src/same.ts")).toBeUndefined();
  expect(await read(1, "src/same.ts")).toBe("example");
  expect(await read(0, "src/keep.ts")).toBe("keep");
  expect(await read(0, "blocked/file.ts")).toBeUndefined();
  expect(await read(2, "src/same.ts")).toBeUndefined();
  await expect(workspaceFiles([a, join(a, "src")])).rejects.toThrow();
});
it("rejects traversal, junctions and hard links", async () => {
  await symlink(join(b, "src"), join(b, "alias"), "junction");
  await symlink(a, join(b, "escape"), "junction");
  await writeFile(join(base, "outside.ts"), "outside");
  await link(join(base, "outside.ts"), join(b, "copy.ts"));
  for (const name of [
    "alias/same.ts",
    "escape/src/keep.ts",
    "copy.ts",
    "../one/src/keep.ts",
    "..\\one\\src\\keep.ts",
    join(a, "src", "keep.ts"),
  ])
    expect(await read(1, name)).toBeUndefined();
});
it.each([
  "secrets.json",
  ".env.ts",
  "credentials.json",
  "client.min.js",
  "api.generated.ts",
  "node_modules/lib.ts",
  "dist/app.js",
  "vendor/lib.py",
])("blocks %s", async (name) => {
  const path = join(b, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "text");
  expect(await read(1, name)).toBeUndefined();
});
it("screens the entire bounded file and observes ignore changes", async () => {
  const dir = join(base, "changing");
  await mkdir(dir);
  const read = await workspaceFiles([dir]);
  const path = join(dir, "sample.ts");
  for (const data of [
    "x".repeat(200000) + "password = value",
    "-----BEGIN PRIVATE KEY-----",
    "@generated",
    "x".repeat(262145),
    Buffer.from([0]),
    Buffer.from([255]),
  ]) {
    await writeFile(path, data);
    expect(await read(0, "sample.ts")).toBeUndefined();
  }
  await writeFile(path, "safe");
  expect(await read(0, "sample.ts")).toBe("safe");
  await writeFile(join(dir, ".gitignore"), "sample.ts");
  expect(await read(0, "sample.ts")).toBeUndefined();
  await writeFile(join(dir, ".gitignore"), Buffer.from([255]));
  expect(await read(0, "sample.ts")).toBeUndefined();
});
