import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Ollama } from "../packages/inference-core/dist/index.js";
import { watchLexicalIndex } from "../packages/codebase-indexer/dist/index.js";
const corpus = JSON.parse(
  await readFile(
    new URL("../tests/fixtures/retrieval.json", import.meta.url),
    "utf8",
  ),
);
const root = await mkdtemp(join(tmpdir(), "kernivio-retrieval-"));
const paths = [join(root, "one"), join(root, "two")];
const controller = new AbortController();
const { signal } = controller;
let batches = 0;
const ollama = new Ollama(async (url, options) => {
  assert.ok(
    [
      "http://127.0.0.1:11434/api/tags",
      "http://127.0.0.1:11434/api/embed",
    ].includes(String(url)),
  );
  if (options.body) {
    const { input } = JSON.parse(options.body);
    batches++;
    assert.ok(
      input.length <= 4 &&
        input.every(
          (s) => Buffer.byteLength(s) <= 240 && !s.includes("BlockedMarker"),
        ),
    );
  }
  return fetch(url, options);
});
try {
  for (const p of paths) await mkdir(p);
  for (const [i, [name, body]] of corpus.entries())
    await writeFile(join(paths[i % 2], name), body);
  await writeFile(join(paths[0], ".gitignore"), "ignored.ts");
  await writeFile(join(paths[0], "ignored.ts"), "BlockedMarker");
  await writeFile(join(paths[1], "private.ts"), "password = BlockedMarker");
  let lexical = 0,
    hybrid = 0;
  for (const mode of ["lexical", "hybrid"]) {
    const start = performance.now();
    const index = await watchLexicalIndex(
      paths,
      signal,
      () => controller.abort(),
      mode === "hybrid" ? ollama.embed.bind(ollama) : undefined,
    );
    try {
      const build = performance.now() - start;
      const times = [];
      let top = 0,
        exact = 0;
      for (const [i, [path, body, query]] of corpus.entries()) {
        const t = performance.now();
        const hits = await index.search(query);
        times.push(performance.now() - t);
        if (hits[0]?.path === path && hits[0].root === i % 2) top++;
        assert.ok(hits.every((h) => corpus.some(([name]) => name === h.path)));
        const identifier = body.match(/function (\w+)/)[1];
        if ((await index.search(identifier, 1))[0]?.path === path) exact++;
      }
      times.sort((a, b) => a - b);
      console.log({
        mode,
        top,
        exact,
        total: corpus.length,
        build,
        p50: times[2],
        p95: times[5],
      });
      assert.equal(exact, corpus.length);
      if (mode === "lexical") {
        lexical = top;
        continue;
      }
      hybrid = top;
      const excerpts = await index.excerpts("refund payment", 300, 1);
      assert.ok(
        Buffer.byteLength(excerpts) <= 300 &&
          JSON.parse(excerpts).path === "billing.ts",
      );
      const changed = join(paths[1], "billing.ts");
      await writeFile(
        changed,
        "// Translate French sentences into English.\nexport function translateDocument() {}",
      );
      for (let i = 0; i < 40; i++) {
        if (
          (await index.search("translateDocument", 1))[0]?.path === "billing.ts"
        )
          break;
        await delay(100);
      }
      assert.equal(
        (await index.search("language translation", 1))[0]?.path,
        "billing.ts",
      );
      await rm(changed);
      await delay(250);
      assert.ok(
        (await index.search("language translation")).every(
          (h) => h.path !== "billing.ts",
        ),
      );
    } finally {
      index.dispose();
    }
  }
  assert.ok(hybrid >= 4 && hybrid > lexical);
  console.log(
    "Verified update, deletion, exclusions and budget. Embedding batches",
    batches,
  );
} finally {
  controller.abort();
  await rm(root, { recursive: true, force: true });
}
