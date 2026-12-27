import { freemem, totalmem } from "node:os";
import { z } from "zod";
import { discoverRuntime, inventoryOf, type Online } from "./discovery.js";
import {
  embeddingModel,
  visionModel,
  registry,
  MiB,
  type Model,
} from "./registry.js";
import { rankLocal, type MemorySample } from "./routing.js";
import type { Ollama } from "./index.js";

const metric = z.number().finite().nonnegative().nullable();
export const roleProof = z
  .strictObject({
    digest: z.string().refine((id) => registry.some((m) => m.digest === id)),
    runtimeVersion: z.string().max(48),
    chat: z.boolean(),
    autocomplete: z.boolean(),
    agent: z.boolean(),
    embeddings: z.boolean(),
    vision: z.boolean(),
    firstTokenMs: metric,
    responseMs: metric,
    insertionMs: metric,
    timings: z
      .strictObject({
        loadMs: metric,
        promptRate: metric,
        generationRate: metric,
      })
      .optional(),
  })
  .refine(
    (p) =>
      (!p.agent || p.chat) &&
      (!p.chat ||
        (p.firstTokenMs !== null &&
          p.responseMs !== null &&
          p.responseMs >= p.firstTokenMs)) &&
      (!p.autocomplete || p.insertionMs !== null),
  );
export type RoleProof = z.infer<typeof roleProof>;
export type CheckRole =
  "chat" | "autocomplete" | "agent" | "embeddings" | "vision";
type Client = Pick<
  Ollama,
  "inspect" | "chat" | "infill" | "embed" | "describeImage"
>;
export type Checks = {
  agent?: (
    chat: (text: string, format: Record<string, unknown>) => Promise<string>,
  ) => Promise<boolean>;
  optional?: boolean;
  image?: Buffer;
  progress?: (role: CheckRole) => void;
  memory?: () => MemorySample;
};

export class VerificationError extends Error {
  constructor(readonly reason: "changed" | "pressure" | "failed") {
    super(reason);
  }
}

export async function verifyRoles(
  client: Client,
  expected: Online,
  model: Model,
  signal: AbortSignal,
  checks: Checks = {},
) {
  const memory =
    checks.memory ?? (() => ({ total: totalmem(), free: freemem() }));
  async function recheck() {
    const runtime = await discoverRuntime((s) => client.inspect(s), signal);
    if (
      runtime.status !== "online" ||
      runtime.version !== expected.version ||
      !expected.installed.includes(model.digest) ||
      !runtime.installed.includes(model.digest)
    )
      throw new VerificationError("changed");
    return runtime;
  }
  const initial = await recheck();
  const route = rankLocal("chat", 256, inventoryOf(initial), memory(), {
    pin: model.digest,
  })[0];
  if (!route) throw new VerificationError("pressure");
  const cold = !route.warm;
  const proof: RoleProof = {
    digest: model.digest,
    runtimeVersion: initial.version,
    chat: false,
    autocomplete: false,
    agent: false,
    embeddings: false,
    vision: false,
    firstTokenMs: null,
    responseMs: null,
    insertionMs: null,
  };
  async function check(
    role: CheckRole,
    run: (abort: AbortSignal) => Promise<boolean>,
  ) {
    signal.throwIfAborted();
    checks.progress?.(role);
    const abort = AbortSignal.any([
      signal,
      // A cold start includes disk reads and model initialization. Keep warm checks short.
      AbortSignal.timeout(
        role === "chat" && cold ? 120000 : role === "vision" ? 90000 : 45000,
      ),
    ]);
    try {
      const ok = await run(abort);
      abort.throwIfAborted();
      proof[role] = ok;
    } catch {
      signal.throwIfAborted();
      proof[role] = false;
    }
  }
  await check("chat", async (abort) => {
    const start = performance.now();
    let answer = "";
    const result = await client.chat(
      model,
      [{ role: "user", content: "Reply with just the single word READY." }],
      abort,
      (chunk) => {
        if (chunk.trim())
          proof.firstTokenMs ??= Math.round(performance.now() - start);
        answer += chunk;
      },
      undefined,
      route.context,
      (timings) => {
        proof.timings = timings;
      },
    );
    proof.responseMs = Math.round(performance.now() - start);
    if (
      result.truncated ||
      !/^ready[.!]?$/i.test(answer.trim()) ||
      proof.firstTokenMs === null
    )
      return false;
    // Confirm that aborting an active stream prevents a successful completion.
    const stop = new AbortController();
    try {
      await client.chat(
        model,
        [{ role: "user", content: "Count from 1 to 5." }],
        AbortSignal.any([abort, stop.signal]),
        () => stop.abort(),
        undefined,
        route.context,
      );
      return false;
    } catch (error) {
      return (
        stop.signal.aborted &&
        error instanceof Error &&
        error.name === "AbortError"
      );
    }
  });
  await check("autocomplete", async (abort) => {
    const start = performance.now();
    const output = await client.infill(
      model,
      {
        prefix: "function add(a, b) {\n  return ",
        suffix: ";\n}",
        multiline: false,
      },
      abort,
      route.context,
    );
    proof.insertionMs = Math.round(performance.now() - start);
    return (
      proof.insertionMs <= 10000 &&
      /^(a\s*\+\s*b|b\s*\+\s*a);?$/.test(output.trim())
    );
  });
  if (proof.chat && checks.agent) {
    const probe = checks.agent;
    await check("agent", (abort) =>
      probe(async (text, format) => {
        let data = "";
        const result = await client.chat(
          model,
          [{ role: "user", content: text }],
          abort,
          (t) => {
            data += t;
          },
          format,
          route.context,
        );
        if (result.truncated) throw new Error("Incomplete decision");
        return data;
      }),
    );
  }
  if (
    checks.optional &&
    initial.installed.includes(embeddingModel.digest) &&
    memory().free > embeddingModel.bytes + 640 * MiB
  ) {
    await check("embeddings", async (abort) => {
      const [vector] = await client.embed(["synthetic code example"], abort);
      return (
        vector?.length === embeddingModel.dimensions &&
        vector.every(Number.isFinite) &&
        vector.some((x) => x !== 0)
      );
    });
  }
  const image = checks.image;
  if (
    checks.optional &&
    image &&
    initial.installed.includes(visionModel.digest) &&
    memory().free > visionModel.bytes + 640 * MiB
  )
    await check("vision", async (abort) =>
      /\bred\b/i.test(await client.describeImage(image, abort)),
    );
  const latest = await recheck();
  proof.vision &&= latest.installed.includes(visionModel.digest);
  proof.embeddings &&= latest.installed.includes(embeddingModel.digest);
  return { runtime: latest, proof: roleProof.parse(proof) };
}
