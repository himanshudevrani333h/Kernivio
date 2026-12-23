import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyStoreModel } from "../scripts/audit-models.mjs";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
it("validates raw and wrapped manifests, license pins and model bytes without network", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kernivio-model-notice-"));
  try {
    const manifests = join(
      dir,
      "manifests",
      "registry.ollama.ai",
      "library",
      "example",
    );
    const blobs = join(dir, "blobs");
    await mkdir(manifests, { recursive: true });
    await mkdir(blobs);
    async function layer(mediaType: string, data: string) {
      const digest = hash(data);
      await writeFile(join(blobs, "sha256-" + digest), data);
      return {
        mediaType,
        digest: "sha256:" + digest,
        size: Buffer.byteLength(data),
      };
    }
    const config = await layer("config", "cfg");
    const weights = await layer("model", "weights");
    const license = await layer(
      "application/vnd.ollama.image.license",
      "notice",
    );
    const manifest = { config, layers: [weights, license] };
    const raw = JSON.stringify(manifest);
    const model = {
      name: "example:small",
      digest: hash(raw),
      license: "Apache-2.0",
      bytes: 16,
    };
    const path = join(manifests, "small");
    const verify = () => verifyStoreModel(dir, model, hash("notice"));
    await writeFile(path, raw);
    await expect(verify()).resolves.toEqual({ files: 3, wrapped: false });
    await expect(verifyStoreModel(dir, model, hash("other"))).rejects.toThrow(
      /license/,
    );
    const source = await layer(
      "application/vnd.docker.distribution.manifest.v2+json",
      raw,
    );
    const wrapped = JSON.stringify({
      config,
      layers: [weights, license, source],
    });
    await writeFile(path, wrapped);
    await expect(verify()).resolves.toEqual({ files: 4, wrapped: true });
    await writeFile(
      path,
      JSON.stringify({ config, layers: [license, weights, source] }),
    );
    await expect(verify()).rejects.toThrow(/differ/);
    await writeFile(path, wrapped);
    await writeFile(join(blobs, "sha256-" + hash("weights")), "changed");
    await expect(verify()).rejects.toThrow(/digest mismatch/);
    await writeFile(join(blobs, "sha256-" + model.digest), "broken");
    await expect(verify()).rejects.toThrow(/differ/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
