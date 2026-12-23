import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkParser,
  renderNotices,
} from "../apps/vscode-extension/notices.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const app = join(root, "apps/vscode-extension");
export const candidate = join(root, "kernivio-dev.vsix");
export const extensionId = "kernivio-dev.kernivio-extension";
export const manifest = JSON.parse(
  readFileSync(join(app, "package.json"), "utf8"),
);
const requireApp = createRequire(join(app, "package.json"));
// Reuse the ZIP reader in the locked VSCE toolchain. Never extract a candidate
// to the filesystem before checking the complete file list and identities.
const vsce = createRequire(requireApp.resolve("@vscode/vsce"));
const { fromBuffer } = vsce("yauzl");
const icon = "media/kernivio.png";
const iconEntry = "extension/" + icon;
// Reviewed 256 x 256 PNG. Recheck the artwork when changing this digest.
const iconSha =
  "21e3bcb4b7c81d6285bfae5fca10cd9ae17f1d61b603844aff4f4200751c57ad";
const files = [
  "package.json",
  "readme.md",
  "LICENSE.txt",
  icon,
  "mcp-local.mjs",
  "dist/extension.js",
  "dist/search-worker.mjs",
  "dist/parser-notices.txt",
  "dist/third-party-notices.txt",
  "dist/tree-sitter.cjs",
  "dist/tree-sitter.wasm",
  "dist/tree-sitter-typescript.wasm",
  "dist/ui/status.js",
  "dist/ui/chat.css",
];
const allowed = new Set([
  "extension.vsixmanifest",
  "[Content_Types].xml",
  ...files.map((file) => "extension/" + file),
]);
export const digest = (data) => createHash("sha256").update(data).digest("hex");

async function contents(bytes) {
  const entries = new Map();
  const zip = await new Promise((ok, fail) =>
    fromBuffer(
      bytes,
      { lazyEntries: true, strictFileNames: true },
      (error, archive) => (error ? fail(error) : ok(archive)),
    ),
  );
  try {
    await new Promise((ok, fail) => {
      zip.once("error", fail);
      zip.once("end", ok);
      zip.on("entry", (entry) => {
        const name = entry.fileName;
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (
          !allowed.has(name) ||
          entries.has(name) ||
          (type && type !== 0o100000) ||
          entry.isEncrypted() ||
          !entry.uncompressedSize ||
          entry.uncompressedSize > 2 * 1024 * 1024
        )
          return fail(Error("Unexpected, duplicate or invalid VSIX entry"));
        zip.openReadStream(entry, (error, stream) => {
          if (error) return fail(error);
          const chunks = [];
          stream.on("error", fail);
          stream.on("data", (chunk) => chunks.push(chunk));
          stream.once("end", () => {
            entries.set(name, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return entries;
}

// A previous package is accepted only by an independently supplied digest.
// A new package must agree byte-for-byte with the local build.
export async function inspectVsix(path, previousSha) {
  const size = statSync(path).size;
  if (!size || size > 8 * 1024 * 1024) throw Error("Invalid VSIX size");
  const bytes = readFileSync(path);
  const sha256 = digest(bytes);
  const previous = previousSha !== undefined;
  if (previous && sha256 !== previousSha)
    throw Error("Previous VSIX checksum mismatch");
  const entries = await contents(bytes);
  if (
    !entries.has("extension/package.json") ||
    !entries.has("extension.vsixmanifest")
  )
    throw Error("Missing required VSIX entry");
  const pkg = JSON.parse(entries.get("extension/package.json").toString());
  // The two earlier development archives predate the JavaScript notices.
  // Accept that layout only as a separately hash-verified rollback input.
  const legacy = previous && ["0.0.1", "0.0.2"].includes(pkg.version);
  const beforeMit = legacy || (previous && pkg.version === "0.0.3");
  const beforeIcon = beforeMit || (previous && pkg.version === "0.0.4");
  for (const file of allowed) {
    if (legacy && file === "extension/dist/third-party-notices.txt") continue;
    if (beforeMit && file === "extension/LICENSE.txt") continue;
    if (beforeIcon && file === iconEntry) continue;
    if (!entries.has(file)) throw Error("Missing required VSIX entry");
  }
  const xml = entries.get("extension.vsixmanifest").toString();
  if (beforeIcon) {
    if (
      entries.has(iconEntry) ||
      pkg.icon !== undefined ||
      xml.includes("<Icon>")
    )
      throw Error("Unexpected icon in historical VSIX");
  } else if (
    pkg.icon !== icon ||
    digest(entries.get(iconEntry)) !== iconSha ||
    !xml.includes(`<Icon>${iconEntry}</Icon>`) ||
    !xml.includes(
      `Type="Microsoft.VisualStudio.Services.Icons.Default" Path="${iconEntry}"`,
    )
  )
    throw Error("Unexpected Kernivio icon or VSIX reference");
  if (
    !beforeMit &&
    (pkg.license !== "MIT" ||
      !entries
        .get("extension/LICENSE.txt")
        .equals(readFileSync(join(root, "LICENSE"))) ||
      !xml.includes("extension/LICENSE.txt"))
  )
    throw Error("Unexpected or missing Kernivio MIT license");
  if (
    pkg.publisher + "." + pkg.name !== extensionId ||
    pkg.private !== true ||
    !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
    pkg.main !== "./dist/extension.js" ||
    !xml.includes(
      'Id="' +
        pkg.name +
        '" Version="' +
        pkg.version +
        '" Publisher="' +
        pkg.publisher +
        '"',
    )
  )
    throw Error("Unexpected package identity or entry point");
  if (!previous) {
    for (const [file, text] of Object.entries(renderNotices()))
      if (!entries.get("extension/dist/" + file).equals(Buffer.from(text)))
        throw Error("Package differs from reviewed notices: " + file);
    for (const name of files) {
      const path = resolve(app, name === "readme.md" ? "README.md" : name);
      if (!entries.get("extension/" + name).equals(readFileSync(path)))
        throw Error("Package differs from local build: " + name);
    }
    checkParser((file) => entries.get("extension/dist/" + file));
  }
  return {
    version: pkg.version,
    sha256,
    entries: entries.size,
    main: digest(entries.get("extension/dist/extension.js")),
    icon: beforeIcon ? undefined : iconSha,
  };
}
