import { it, expect, vi } from "vitest";
import { replacement } from "../packages/chat-engine/src/index";
it("preserves literal Markdown and trailing blank lines for merge choices", () => {
  const raw = "~~~\nbody\n~~~\n".replaceAll("~", String.fromCharCode(96));
  expect(replacement(raw, false, true)).toBe(raw);
  expect(replacement(raw, false)).toBe("body");
  expect(() => replacement("\u202e", false, true)).toThrow();
});
import { createRequire } from "node:module";
import { mkdtemp, writeFile, link, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  identifierChange,
  nextIdentifier,
} from "../packages/autocomplete-engine/src/index";
import {
  conflictAt,
  composePreset,
  presetSchema,
} from "../packages/chat-engine/src/index";
import {
  imagePixels,
  Ollama,
  visionModel,
} from "../packages/inference-core/src/index";
import { workspacePng } from "../packages/codebase-indexer/src/index";
const png: () => Buffer = createRequire(import.meta.url)("./fixture-image.cjs");

it("predicts only whole identifiers and wraps to earlier occurrences", () => {
  const change = identifierChange("let size=1; size", "let total=1; size");
  expect(change).toEqual({ from: "size", to: "total", end: 9 });
  expect(nextIdentifier("size sizeMax _size 大size", "size", 4)).toBe(0);
  expect(nextIdentifier("sizeMax", "size", 0)).toBeUndefined();
  expect(identifierChange("a + b", "c - d")).toBeUndefined();
  expect(identifierChange("name", "name")).toBeUndefined();
});
it("keeps conflict choices scoped to the cursor and rejects ambiguous markers", () => {
  const body = ["<<<<<<< HEAD", "A", "=======", "B", ">>>>>>> other"];
  expect(conflictAt([...body, ...body], 8)).toEqual({
    start: 5,
    end: 9,
    current: "A",
    incoming: "B",
    both: "A\nB",
  });
  for (const bad of [
    body.slice(0, 4),
    ["<<<<<<<", ...body],
    ["<<<<<<<", "||||||| base", ...body.slice(1)],
  ])
    expect(conflictAt(bad, 1)).toBeUndefined();
});
it("validates custom instructions, prompt reuse, modes and byte budget", () => {
  const profile = {
    name: "Simple",
    mode: "ask",
    instructions: "Be brief.",
    prompt: "Describe the loop.",
  } as const;
  expect(composePreset(profile)).toBe("Be brief.\nDescribe the loop.");
  expect(() =>
    composePreset({ ...profile, prompt: "界".repeat(180) }),
  ).toThrow();
  expect(() => composePreset({ ...profile, instructions: "\u202e" })).toThrow();
  expect(presetSchema.safeParse({ ...profile, mode: "root" }).success).toBe(
    false,
  );
  expect(presetSchema.safeParse({ ...profile, approve: true }).success).toBe(
    false,
  );
});
it("drops image metadata and blocks corrupted, trailing and oversized data", () => {
  const bytes = png();
  expect(bytes.includes("private-metadata")).toBe(true);
  expect(imagePixels(bytes).includes("private-metadata")).toBe(false);
  for (const bad of [
    bytes.subarray(0, -2),
    Buffer.concat([bytes, bytes]),
    Buffer.alloc(2097153),
  ])
    expect(() => imagePixels(bad)).toThrow();
  bytes[60] = 99;
  expect(() => imagePixels(bytes)).toThrow();
});
it("rejects ignored, linked, hidden, oversized and out-of-root screenshots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kernivio-png-"));
  try {
    await writeFile(join(dir, ".gitignore"), "ignored.png\n");
    const image = png();
    for (const name of [
      "ok.png",
      "ignored.png",
      ".private.png",
      "other.jpg",
      "linked.png",
    ])
      await writeFile(join(dir, name), image);
    await link(join(dir, "linked.png"), join(dir, "other.png"));
    await writeFile(join(dir, "large.png"), Buffer.alloc(2097153));
    expect(await workspacePng(dir, "ok.png")).toEqual(image);
    for (const name of [
      "ignored.png",
      ".private.png",
      "other.jpg",
      "linked.png",
      "../outside.png",
      "large.png",
    ])
      await expect(workspacePng(dir, name)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("withholds pixels on missing, changed and remote model tags", async () => {
  for (const models of [
    [],
    [{ ...visionModel, digest: "wrong" }],
    [{ ...visionModel, remote_host: "external" }],
  ]) {
    const request = vi.fn(async () => Response.json({ models }));
    await expect(
      new Ollama(request).describeImage(png(), new AbortController().signal),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/tags",
      expect.not.objectContaining({ body: expect.anything() }),
    );
  }
});
