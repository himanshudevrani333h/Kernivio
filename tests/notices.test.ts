import { expect, it } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  checkParser,
  renderNotices,
  verifyBundle,
} from "../apps/vscode-extension/notices.mjs";

const fromApp = createRequire(
  new URL("../apps/vscode-extension/package.json", import.meta.url),
);
const fromIndexer = createRequire(
  new URL("../packages/codebase-indexer/package.json", import.meta.url),
);
const host = [fromApp.resolve("zod"), fromIndexer.resolve("ignore")];
it("requires the packages actually contributing to each bundle", () => {
  expect(() => verifyBundle("extension.js", [...host, host[0]])).not.toThrow();
  expect(() => verifyBundle("extension.js", [host[0]])).toThrow(
    /Missing expected dependency/,
  );
  expect(() =>
    verifyBundle("search-worker.mjs", [...host, fromApp.resolve("react")]),
  ).toThrow(/Unreviewed dependency/);
  expect(() =>
    verifyBundle("extension.js", [
      ...host,
      join("node_modules", "@unreviewed", "pkg", "index.js"),
    ]),
  ).toThrow(/Unreviewed dependency/);
  expect(() => verifyBundle("other.js", host)).toThrow(/Unknown bundle/);
});
it("recognizes the nested scheduler and Rollup's virtual module identifiers", () => {
  const dom = fromApp.resolve("react-dom");
  expect(() =>
    verifyBundle("ui/status.js", [
      "\0" + fromApp.resolve("react") + "?commonjs-module",
      dom,
      createRequire(dom).resolve("scheduler"),
      fromApp.resolve("zod"),
    ]),
  ).not.toThrow();
});
it("rejects changed copied parser bytes", () => {
  expect(() => checkParser(() => Buffer.from("invalid"))).toThrow(
    /Review changed third-party file/,
  );
});
it("includes attribution, the MIT text and the reviewed versions in portable notices", () => {
  const notices = renderNotices();
  const js = notices["third-party-notices.txt"];
  const parser = notices["parser-notices.txt"];
  for (const text of [
    "react 19.3.1",
    "react-dom 19.3.1",
    "scheduler 0.28.0",
    "ignore 7.0.18",
    "zod 4.6.7",
    "Meta Platforms",
    "Colin McDonnell",
    "Kael Zhang",
  ])
    expect(js).toContain(text);
  for (const text of [
    "@vscode/tree-sitter-wasm 0.3.1",
    "Microsoft Corporation",
    "2018-2024 Max Brunsfeld",
    "2017 Max Brunsfeld",
    "2014 Max Brunsfeld",
  ])
    expect(parser).toContain(text);
  for (const [text, count] of [
    [js, 3],
    [parser, 2],
  ] as const) {
    expect(text.match(/Permission is hereby granted/gi)).toHaveLength(count);
    expect(text.match(/THE SOFTWARE IS PROVIDED/gi)).toHaveLength(count);
    expect(text).not.toContain(process.cwd());
  }
});
