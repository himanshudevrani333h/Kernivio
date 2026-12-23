// Assemble a local, offline CPU sidecar from already verified files. Never download.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { verifyNativePackage } from "../packages/inference-core/dist/index.js";
import {
  cpuFiles,
  gguf,
} from "../packages/inference-core/dist/native-manifest.js";
if (process.platform !== "win32" || process.arch !== "x64")
  throw Error("Windows x64 package only.");
const base = resolve(".smoke/ollama02");
const dir = resolve(process.argv[2] ?? join(base, "lib/ollama"));
const weights = resolve(
  process.argv[3] ?? join(base, "models/blobs/sha256-" + gguf.digest),
);
const folder = resolve(".smoke");
await mkdir(folder, { recursive: true });
const archive = join(folder, "kernivio-cpu-win32-x64.zip");
const tar = join(process.env.SystemRoot, "System32", "tar.exe");
const files = Object.keys(cpuFiles)
  .filter((f) => f !== "llama-quantize.exe")
  .sort();
const hash = (data) => createHash("sha256").update(data).digest("hex");
await verifyNativePackage(
  join(dir, "llama-server.exe"),
  weights,
  AbortSignal.timeout(90000),
);
const pack = (args, cwd = dir) =>
  execFileSync(tar, args, {
    cwd,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 10 * 1024 * 1024,
    env: { SystemRoot: process.env.SystemRoot },
  });
if (!existsSync(archive)) {
  for (const name of files)
    assert.equal(hash(await readFile(join(dir, name))), cpuFiles[name]);
  pack(["-a", "-cf", archive, ...files]);
}
assert.deepEqual(
  pack(["-tf", archive]).toString().trim().split(/\r?\n/).sort(),
  files,
);
for (const file of files)
  assert.equal(hash(pack(["-xOf", archive, file])), cpuFiles[file]);
console.log(
  files.length,
  "verified CPU entries and original notices, archive SHA-256",
  hash(await readFile(archive)),
);
