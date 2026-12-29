import { afterEach, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import {
  app,
  digest,
  inspectVsix,
  manifest,
  marketplaceManifest,
} from "../scripts/vsix-audit.mjs";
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
async function fixture(change: string, marketplace = false) {
  const dir = await mkdtemp(join(tmpdir(), "kernivio-vsix-"));
  dirs.push(dir);
  const file = join(dir, "test.vsix");
  const archive = new ZipFile();
  const data = buffer(archive.outputStream);
  function add(
    name: string,
    contents: string | Buffer = "sample",
    mode = 0o100644,
  ) {
    archive.addBuffer(Buffer.from(contents), name, { mode });
  }
  const beforeIcon = change === "legacy" || change === "before-icon";
  const identity = {
    ...(marketplace ? marketplaceManifest() : manifest),
    version:
      change === "legacy" ? "0.0.2" : beforeIcon ? "0.0.4" : manifest.version,
    icon: beforeIcon
      ? undefined
      : change === "icon-path"
        ? "../other.png"
        : manifest.icon,
    ...(marketplace ? {} : { private: change !== "public" }),
  };
  if (change === "publisher") identity.publisher = "kernivio-dev";
  if (change === "scripts") identity.scripts = { build: "unexpected" };
  if (change === "preview") identity.preview = true;
  if (change === "private") identity.private = true;
  if (marketplace && change !== "no-changelog") add("extension/changelog.md");
  add("extension/package.json", JSON.stringify(identity));
  const icon = "extension/media/kernivio.png";
  if (!beforeIcon && change !== "missing-icon")
    add(
      icon,
      change === "changed-icon"
        ? "bad"
        : await readFile(join(app, manifest.icon)),
    );
  if (!beforeIcon && change !== "no-mask")
    add(
      "extension/media/agent.svg",
      change === "bad-mask"
        ? "bad"
        : await readFile(join(app, "media/agent.svg")),
    );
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
      '" /><License>extension/LICENSE.txt</License>' +
      (marketplace
        ? `<GalleryFlags>Public${change === "flag" ? " Preview" : ""}</GalleryFlags><Asset Path="extension/changelog.md" />`
        : "") +
      (change === "pre-release"
        ? '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />'
        : "") +
      (beforeIcon
        ? ""
        : `<Icon>${change === "icon-xml" ? "other.png" : icon}</Icon>` +
          `<Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="${change === "icon-asset" ? "other.png" : icon}" />`),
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
  "no-mask",
  "bad-mask",
  "missing-icon",
  "changed-icon",
  "icon-path",
  "icon-xml",
  "icon-asset",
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
    entries: 17,
    release: false,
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
it("accepts an iconless 0.0.4 only with an independent rollback hash", async () => {
  const { file, sha } = await fixture("before-icon");
  await expect(inspectVsix(file)).rejects.toThrow(/Missing required/);
  await expect(inspectVsix(file, sha)).resolves.toMatchObject({
    version: "0.0.4",
    entries: 15,
    icon: undefined,
  });
});
it("ships a square 256 pixel PNG in the private preview", async () => {
  expect(manifest).toMatchObject({
    private: true,
    preview: true,
    icon: "media/kernivio.png",
  });
  const png = await readFile(join(app, manifest.icon));
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
});
it("rejects changed payloads even if notices match the reviewed text", async () => {
  const { file } = await fixture("payload");
  await expect(inspectVsix(file)).rejects.toThrow(/differs from local build/);
});

it("keeps the two extension identities and package layouts separate", async () => {
  const release = await fixture("release", true);
  const preview = await fixture("normal");
  await expect(
    inspectVsix(release.file, release.sha, true),
  ).resolves.toMatchObject({
    version: manifest.version,
    entries: 18,
    release: true,
  });
  await expect(inspectVsix(release.file, release.sha)).rejects.toThrow(
    /Unexpected/,
  );
  await expect(inspectVsix(preview.file, preview.sha, true)).rejects.toThrow(
    /Missing required/,
  );
  expect(marketplaceManifest()).toMatchObject({
    publisher: "Kernivio",
    name: "kernivio-extension",
    displayName: "Kernivio",
  });
  expect(manifest.publisher).toBe("kernivio-dev");
});
it.each([
  "publisher",
  "preview",
  "private",
  "scripts",
  "no-changelog",
  "flag",
  "pre-release",
  "changed-icon",
  "changed-license",
  "extra",
  "duplicate",
])(
  "rejects %s in a Marketplace archive even with a matching digest",
  async (change) => {
    const { file, sha } = await fixture(change, true);
    await expect(inspectVsix(file, sha, true)).rejects.toThrow(
      /Unexpected|Missing required/,
    );
  },
);
it("ships the current release notes and pinned HTTPS screenshots", async () => {
  const notes = await readFile(join(app, "CHANGELOG.md"), "utf8");
  const readme = await readFile(join(app, "README.md"), "utf8");
  expect(notes.split(/\r?\n/).find((line) => line.startsWith("## "))).toBe(
    "## " + manifest.version,
  );
  expect(readme).not.toMatch(
    /Development preview|Install from VSIX|development publisher identity/,
  );
  const images = Array.from(
    readme.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g),
    (m) => m[1],
  );
  expect(images).toHaveLength(2);
  expect(images[0]).toMatch(/\/media\/agent\.png$/);
  expect(images[1]).toMatch(/\/media\/review\.png$/);
  expect(readme).not.toContain("media/sidebar.png");
  for (const image of images)
    expect(image).toMatch(
      /^https:\/\/raw\.githubusercontent\.com\/himanshudevrani333h\/Kernivio\/[0-9a-f]{40}\/apps\/vscode-extension\/media\/(agent|review)\.png$/,
    );
});
