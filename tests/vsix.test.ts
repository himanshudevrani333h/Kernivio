import { afterEach, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { app, digest, inspectVsix, manifest } from "../scripts/vsix-audit.mjs";
import { renderNotices } from "../apps/vscode-extension/notices.mjs";

// Exercise real ZIP decoding using the same locked writer as VSCE. No built
// assets are required for these negative tests.
const fromApp = createRequire(join(app, "package.json"));
const { ZipFile } = createRequire(fromApp.resolve("@vscode/vsce"))("yazl");
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});
async function fixture(change: string) {
  const dir = await mkdtemp(join(tmpdir(), "kernivio-vsix-"));
  dirs.push(dir);
  const file = join(dir, "test.vsix");
  const archive = new ZipFile();
  const data = buffer(archive.outputStream);
  function add(name: string, contents = "sample", mode = 0o100644) {
    archive.addBuffer(Buffer.from(contents), name, { mode });
  }
  const identity = {
    ...manifest,
    version: change === "legacy" ? "0.0.2" : manifest.version,
    private: change !== "public",
  };
  add("extension/package.json", JSON.stringify(identity));
  if (change !== "legacy" && change !== "no-license")
    add(
      "extension/LICENSE.txt",
      change === "changed-license"
        ? "bad"
        : await readFile(join(app, "LICENSE.txt"), "utf8"),
    );
  add(
    "extension.vsixmanifest",
    '<Identity Id="' +
      identity.name +
      '" Version="' +
      identity.version +
      '" Publisher="' +
      identity.publisher +
      '" /><License>extension/LICENSE.txt</License>',
  );
  add("[Content_Types].xml");
  add("extension/readme.md");
  add(
    "extension/mcp-local.mjs",
    "sample",
    change === "link" ? 0o120777 : 0o100644,
  );
  for (const name of [
    "extension.js",
    "search-worker.mjs",
    "tree-sitter.cjs",
    "tree-sitter.wasm",
    "tree-sitter-typescript.wasm",
    "ui/status.js",
    "ui/chat.css",
    "parser-notices.txt",
    "third-party-notices.txt",
  ]) {
    if (change === "missing" && name === "parser-notices.txt") continue;
    if (
      ["legacy", "no-js-notice"].includes(change) &&
      name === "third-party-notices.txt"
    )
      continue;
    if (change === "payload" && name.endsWith("notices.txt"))
      add("extension/dist/" + name, renderNotices()[name]);
    else add("extension/dist/" + name);
  }
  if (change === "extra") add("extension/weights.gguf");
  if (change === "duplicate") add("extension/package.json");
  archive.end();
  const bytes = await data;
  await writeFile(file, bytes);
  return { file, sha: digest(bytes) };
}

it.each([
  "extra",
  "duplicate",
  "link",
  "missing",
  "no-js-notice",
  "public",
  "no-license",
  "changed-license",
])("refuses %s even for a hash-matched archive", async (change) => {
  const { file, sha } = await fixture(change);
  await expect(inspectVsix(file, sha)).rejects.toThrow(
    /Unexpected|Missing required/,
  );
});
it("rejects a wrong rollback digest and changed development payloads", async () => {
  const { file, sha } = await fixture("changed");
  await expect(inspectVsix(file, sha)).resolves.toMatchObject({
    version: manifest.version,
    entries: 15,
  });
  await expect(inspectVsix(file, "0".repeat(64))).rejects.toThrow(/checksum/);
  await expect(inspectVsix(file)).rejects.toThrow(
    /differs from reviewed notices/,
  );
});
it("only permits the old notice layout with an independent rollback hash", async () => {
  const { file, sha } = await fixture("legacy");
  await expect(inspectVsix(file)).rejects.toThrow(/Missing required/);
  await expect(inspectVsix(file, sha)).resolves.toMatchObject({
    version: "0.0.2",
    entries: 13,
  });
});
it("rejects changed payloads even if notices match the reviewed text", async () => {
  const { file } = await fixture("payload");
  await expect(inspectVsix(file)).rejects.toThrow(/differs from local build/);
});
