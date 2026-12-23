// Reviewed inputs for the development archive. These are the licenses of
// bundled components. They do not assign a license to Kernivio.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("./", import.meta.url));
const fromApp = createRequire(import.meta.url);
const fromIndexer = createRequire(
  new URL("../../packages/codebase-indexer/package.json", import.meta.url),
);
const fromReactDom = createRequire(fromApp.resolve("react-dom"));
const metaLicense =
  "da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93";
const reviewed = new Map([
  [
    "ignore",
    [
      "7.0.18",
      "9c94db23dc4b1e9aaee5d195668b916afc71efed54af226b66cf0ccc4389c1c0",
      fromIndexer,
      "LICENSE-MIT",
    ],
  ],
  ["react", ["19.3.1", metaLicense, fromApp]],
  ["react-dom", ["19.3.1", metaLicense, fromApp]],
  ["scheduler", ["0.28.0", metaLicense, fromReactDom]],
  [
    "zod",
    [
      "4.6.7",
      "3f1189b28e3866e0d979968d466b78f813f76827cfdca1fbb124cc0a5c8841f8",
      fromApp,
    ],
  ],
  [
    "@vscode/tree-sitter-wasm",
    [
      "0.3.1",
      "c2cfccb812fe482101a8f04597dfc5a9991a6b2748266c47ac91b6a5aae15383",
      fromIndexer,
    ],
  ],
]);
const bundles = {
  "extension.js": ["ignore", "zod"],
  "search-worker.mjs": ["ignore", "zod"],
  "ui/status.js": ["react", "react-dom", "scheduler", "zod"],
};
const parserFiles = {
  "tree-sitter.cjs":
    "874f4a37c4beddef04d8eb9a8dbd28a65b63111f2d2123a38fd3f5333ee046dd",
  "tree-sitter.wasm":
    "3a31af706ffdf4a7116b064cdd4988df6791823298615009fc5b6bccbd42909b",
  "tree-sitter-typescript.wasm":
    "778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d",
};
function checkHash(file, bytes, expected) {
  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    throw Error("Review changed third-party file: " + file);
}
export function checkParser(read) {
  for (const [file, expected] of Object.entries(parserFiles))
    checkHash(file, read(file), expected);
}

function packageDir(name) {
  const [, , req] = reviewed.get(name);
  const entry = dirname(req.resolve(name));
  return name === "@vscode/tree-sitter-wasm" ? dirname(entry) : entry;
}

// Resolve the actual contributing package, including pnpm's nested paths.
// Checking the directory catches a second copy at a different revision.
export function verifyBundle(output, modules) {
  const expected = new Set(bundles[output]);
  if (!expected.size) throw Error("Unknown bundle");
  const seen = new Set();
  for (const id of modules) {
    const path = id.replace(/^\0/, "").split("?")[0].replaceAll("\\", "/");
    const prefix = "node_modules/";
    const i = path.lastIndexOf(prefix);
    if (i < 0) continue;
    const rest = path.slice(i + prefix.length);
    const name = rest
      .split("/")
      .slice(0, rest.startsWith("@") ? 2 : 1)
      .join("/");
    if (!bundles[output].includes(name))
      throw Error("Unreviewed dependency in " + output + ": " + name);
    const actual = resolve(here, path.slice(0, i + prefix.length), name);
    if (
      !seen.has(actual) &&
      realpathSync(actual) !== realpathSync(packageDir(name))
    )
      throw Error("Unreviewed dependency location for " + name);
    seen.add(actual);
    expected.delete(name);
  }
  if (expected.size)
    throw Error(
      "Missing expected dependency in " +
        output +
        ": " +
        [...expected].join(", "),
    );
}

export function renderNotices() {
  const licenses = new Map();
  for (const [name, [version, hash, , file = "LICENSE"]] of reviewed) {
    const dir = packageDir(name);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (pkg.name !== name || pkg.version !== version || pkg.license !== "MIT")
      throw Error("Review dependency version and license for " + name);
    const bytes = readFileSync(join(dir, file));
    checkHash(name + "/" + file, bytes, hash);
    licenses.set(
      name,
      bytes.toString("utf8").replaceAll("\r\n", "\n").trimEnd(),
    );
  }
  const js = [
    "Third-party notices for Kernivio",
    "These licenses apply to the named components only.",
  ];
  for (const [output, names] of Object.entries(bundles)) {
    js.push(
      output +
        " includes " +
        names.map((n) => n + " " + reviewed.get(n)[0]).join(", "),
    );
  }
  for (const group of [
    ["ignore"],
    ["react", "react-dom", "scheduler"],
    ["zod"],
  ]) {
    js.push(
      "",
      group.map((n) => n + " " + reviewed.get(n)[0]).join(", "),
      licenses.get(group[0]),
    );
  }
  js.push(
    "",
    "See parser-notices.txt for the JavaScript loader and WebAssembly parser assets.",
    "",
  );
  // The three upstream Tree-sitter MIT grant and warranty paragraphs match
  // the text in Zod's installed MIT license apart from whitespace.
  const mit = licenses.get("zod");
  const start = mit.indexOf("Permission is hereby granted");
  if (start < 0) throw Error("Missing MIT permission text");
  const parser = [
    "@vscode/tree-sitter-wasm 0.3.1",
    "Includes tree-sitter.cjs, tree-sitter.wasm and tree-sitter-typescript.wasm.",
    licenses.get("@vscode/tree-sitter-wasm"),
    "",
    "Tree-sitter runtime and grammar components",
    "MIT License",
    "",
    "Tree-sitter runtime - Copyright (c) 2018-2024 Max Brunsfeld",
    "TypeScript grammar - Copyright (c) 2017 Max Brunsfeld",
    "JavaScript grammar - Copyright (c) 2014 Max Brunsfeld",
    "",
    mit.slice(start),
    "",
  ];
  return {
    "third-party-notices.txt": js.join("\n"),
    "parser-notices.txt": parser.join("\n"),
  };
}
