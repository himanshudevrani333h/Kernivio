// Read-only release check for an operator-supplied Ollama store. Never start
// Ollama, pull a model, use the default store or disclose model contents.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const originalType = "application/vnd.docker.distribution.manifest.v2+json";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function regular(path, size) {
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    (await realpath(path)) !== path ||
    (size !== undefined && stat.size !== size)
  )
    throw Error("Invalid store file or size");
  return stat;
}
async function metadata(path) {
  if ((await regular(path)).size > 65536)
    throw Error("Oversized model metadata");
  return readFile(path);
}

export async function verifyStoreModel(store, model, license) {
  const root = await realpath(store);
  const [name, tag] = model.name.split(":");
  if (
    !/^[a-z0-9._-]+:[a-z0-9._-]+$/.test(model.name) ||
    [name, tag].some((p) => p === "." || p === "..") ||
    !/^[a-f0-9]{64}$/.test(model.digest)
  )
    throw Error("Invalid registry pin");
  const bytes = await metadata(
    join(root, "manifests", "registry.ollama.ai", "library", name, tag),
  );
  const manifest = JSON.parse(bytes);
  const wrapped = hash(bytes) !== model.digest;
  if (wrapped) {
    // A local manifest can append a descriptor of the original registry
    // manifest. Verify the original bytes AND every remaining descriptor.
    const descriptor = manifest.layers.pop();
    if (
      descriptor?.mediaType !== originalType ||
      descriptor.digest !== "sha256:" + model.digest
    )
      throw Error("Unexpected local manifest");
    const original = await metadata(
      join(root, "blobs", "sha256-" + model.digest),
    );
    if (
      hash(original) !== model.digest ||
      descriptor.size !== original.length ||
      !isDeepStrictEqual(manifest, JSON.parse(original))
    )
      throw Error("Local layers differ from the pinned manifest");
  }
  const licenses = manifest.layers.filter(
    (l) => l.mediaType === "application/vnd.ollama.image.license",
  );
  if (
    model.license !== "Apache-2.0" ||
    licenses.length !== 1 ||
    licenses[0].digest !== "sha256:" + license
  )
    throw Error("Review the model license layer");
  const files = [manifest.config, ...manifest.layers];
  let total = 0;
  for (const file of files) {
    if (
      !/^sha256:[a-f0-9]{64}$/.test(file.digest) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 1
    )
      throw Error("Invalid layer descriptor");
    const path = join(root, "blobs", file.digest.replace(":", "-"));
    await regular(path, file.size);
    const sha = createHash("sha256");
    for await (const chunk of createReadStream(path)) sha.update(chunk);
    if ("sha256:" + sha.digest("hex") !== file.digest)
      throw Error("Layer digest mismatch");
    total += file.size;
  }
  if (total !== model.bytes) throw Error("Registry download size mismatch");
  return { files: files.length + Number(wrapped), wrapped };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 3)
    throw Error("Supply a trusted Ollama models directory");
  const { registry, embeddingModel, visionModel } =
    await import("../packages/inference-core/dist/index.js");
  const qwen =
    "832dd9e00a68dd83b3c3fb9f5588dad7dcf337a0db50f7d9483f310cd292e92e";
  const other =
    "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4";
  for (const model of [...registry, embeddingModel, visionModel]) {
    const result = await verifyStoreModel(
      process.argv[2],
      model,
      registry.includes(model) ? qwen : other,
    );
    console.log(
      model.name,
      model.license,
      "verified files",
      result.files,
      "original manifest layer",
      result.wrapped,
    );
  }
}
