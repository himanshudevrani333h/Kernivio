import { sampleMemory } from "@kernivio/hardware-profiler";
import { z } from "zod";
import {
  agentEvidence,
  failureReason,
  InvalidDecision,
  type Probe,
  type Failure,
  type SendDecision,
} from "./agentEvidence.js";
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
    evidence: agentEvidence.optional(),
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
      (!p.evidence ||
        (p.agent === !!p.evidence.strategy && (!p.agent || p.evidence.code))) &&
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
> &
  Partial<Pick<Ollama, "modelInfo" | "toolAction">>;
export type Checks = {
  agent?: Probe;
  attemptMs?: number;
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
  const memory = checks.memory ?? sampleMemory;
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
  const route = rankLocal("chat", 256, inventoryOf(initial), await memory(), {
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
    const start = performance.now();
    const evidence: NonNullable<RoleProof["evidence"]> = {
      strategy: null,
      code: false,
      failures: [],
      elapsedMs: 0,
    };
    proof.evidence = evidence;
    const probe = checks.agent;
    checks.progress?.("agent");
    let stage: Failure["stage"] = "metadata";
    function record(
      error: unknown,
      attempt: number,
      strategy?: Failure["strategy"],
    ) {
      signal.throwIfAborted();
      evidence.failures.push({
        stage,
        reason: failureReason(error),
        attempt,
        ...(strategy ? { strategy } : {}),
      });
    }
    if (client.modelInfo)
      try {
        evidence.facts = await client.modelInfo(model, signal);
      } catch (error) {
        record(error, 1);
      }
    const facts = evidence.facts;
    const activeInventory = inventoryOf(await recheck());
    const admitted = async () =>
      rankLocal("agent", 1536, activeInventory, await memory(), {
        pin: model.digest,
      })[0];
    if (
      facts?.quantization === "mismatch" ||
      (facts?.context != null && facts.context < 2048)
    ) {
      evidence.failures.push({
        stage: "metadata",
        reason: "configuration",
        attempt: 1,
      });
    } else if (facts && !facts.completion) {
      evidence.failures.push({
        stage: "metadata",
        reason: "unsupported",
        attempt: 1,
      });
    } else if (!(await admitted())) {
      evidence.failures.push({ stage: "agent", reason: "memory", attempt: 1 });
    } else {
      const overall = AbortSignal.timeout(360000);
      async function bounded<T>(
        work: (s: AbortSignal) => Promise<T>,
      ): Promise<T> {
        const s = AbortSignal.any([
          signal,
          AbortSignal.timeout(checks.attemptMs ?? 180000),
          overall,
        ]);
        s.throwIfAborted();
        let cancel = () => {};
        const stop = new Promise<never>((_, reject) => {
          cancel = () => reject(s.reason);
          s.addEventListener("abort", cancel, { once: true });
        });
        try {
          return await Promise.race([work(s), stop]);
        } finally {
          s.removeEventListener("abort", cancel);
        }
      }
      const structured =
        (s: AbortSignal): SendDecision =>
        async (text, format) => {
          s.throwIfAborted();
          let answer = "";
          const result = await client.chat(
            model,
            [{ role: "user", content: text }],
            s,
            (chunk) => {
              answer += chunk;
            },
            format,
            2048,
          );
          if (result.truncated) throw new InvalidDecision();
          return answer;
        };
      stage = "code";
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const answer = await bounded((s) =>
            structured(s)(
              attempt === 1
                ? "Write one JavaScript return statement adding a and b. Respond as JSON with a code string only."
                : "Fill the body of function sum(a,b){ /* here */ } with one return statement. JSON field code contains just that statement, no prose.",
              {
                type: "object",
                properties: { code: { type: "string" } },
                required: ["code"],
                additionalProperties: false,
              },
            ),
          );
          const value = z
            .strictObject({ code: z.string().max(150) })
            .parse(JSON.parse(answer));
          if (
            !/^return[ \t]+(?:(?:a\s*\+\s*b|b\s*\+\s*a)|\(\s*(?:a\s*\+\s*b|b\s*\+\s*a)\s*\))\s*;?$/.test(
              value.code.trim(),
            )
          )
            throw new InvalidDecision();
          evidence.code = true;
          break;
        } catch (error) {
          record(error, attempt);
        }
      }
      const strategies = ["native", "structured"] as const;
      if (evidence.code)
        for (const kind of strategies) {
          if (kind === "native" && (!facts?.tools || !client.toolAction))
            continue;
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (!(await admitted())) {
              evidence.failures.push({
                stage: "agent",
                reason: "memory",
                attempt,
                strategy: kind,
              });
              break;
            }
            try {
              const passed = await bounded((s) =>
                probe(
                  (text, format, result) => {
                    const prompt =
                      (attempt === 2
                        ? "Use the specified fields exactly. Short answers only. "
                        : "") + text;
                    if (kind === "native" && stage !== "plan")
                      return client.toolAction!(
                        model,
                        "Make one function call using the available functions. " +
                          prompt,
                        format,
                        s,
                        2048,
                        result,
                      );
                    return structured(s)(
                      stage === "plan" || stage === "result"
                        ? prompt
                        : "Return one JSON object with tool and root 0. " +
                            prompt,
                      format,
                    );
                  },
                  (next) => {
                    stage = next;
                  },
                ),
              );
              if (!passed) throw new InvalidDecision();
              proof.agent = true;
              evidence.strategy = kind;
              break;
            } catch (error) {
              record(error, attempt, kind);
              if (failureReason(error) === "memory") break;
            }
          }
          if (proof.agent) break;
        }
    }
    evidence.elapsedMs = Math.round(performance.now() - start);
  }
  if (
    checks.optional &&
    initial.installed.includes(embeddingModel.digest) &&
    (await memory()).free > embeddingModel.bytes + 640 * MiB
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
    (await memory()).free > visionModel.bytes + 640 * MiB
  )
    await check("vision", async (abort) =>
      /\bred\b/i.test(await client.describeImage(image, abort)),
    );
  const latest = await recheck();
  proof.vision &&= latest.installed.includes(visionModel.digest);
  proof.embeddings &&= latest.installed.includes(embeddingModel.digest);
  return { runtime: latest, proof: roleProof.parse(proof) };
}
