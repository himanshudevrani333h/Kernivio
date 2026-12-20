import { createHash } from "node:crypto";
import { z } from "zod";
import type { BenchmarkPort } from "@kernivio/hardware-profiler";
import {
  available,
  embeddingModel,
  capabilities,
  InferenceError,
  registry,
  requiredDisk,
  type Inventory,
  type Model,
} from "./registry.js";
import { frames, limited, type Requester } from "./transport.js";
export * from "./registry.js";
const local = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      digest: z.string().transform((s) => s.replace(/^sha256:/, "")),
      remote_model: z.string().optional(),
      remote_host: z.string().optional(),
    }),
  ),
});
const metric = z.number().nonnegative().optional();
const token = z.object({
  done: z.boolean(),
  done_reason: z.string().optional(),
  response: z.string(),
  load_duration: metric,
  prompt_eval_count: metric,
  prompt_eval_duration: metric,
  eval_count: metric,
  eval_duration: metric,
});
const progress = z.object({
  status: z.string(),
  completed: metric,
  total: metric,
});
type Output = (text: string) => void;
export type ChatMessage = {
  role: "user" | "assistant" | "system";
  content: string;
};
export interface Infill {
  prefix: string;
  suffix: string;
  multiline: boolean;
}
export interface Generation {
  truncated: boolean;
  loadNs: number | undefined;
  prefillTokens: number | undefined;
  prefillNs: number | undefined;
  generatedTokens: number | undefined;
  generationNs: number | undefined;
}
export interface Provider {
  embed?(input: readonly string[], signal: AbortSignal): Promise<number[][]>;
  chat(
    model: Model,
    messages: readonly ChatMessage[],
    signal: AbortSignal,
    onToken: Output,
  ): Promise<{ truncated: boolean }>;
  readonly capabilities: Readonly<Record<keyof typeof capabilities, boolean>>;
  inspect(signal: AbortSignal): Promise<Inventory>;
  infill(model: Model, input: Infill, signal: AbortSignal): Promise<string>;
  install(
    model: Model,
    free: number | null,
    consent: boolean,
    signal: AbortSignal,
    report: Output,
    replaceDigest?: string,
  ): Promise<void>;
  generate(
    model: Model,
    prompt: string,
    signal: AbortSignal,
    onToken: Output,
  ): Promise<Generation>;
  unload(model: Model, signal: AbortSignal): Promise<void>;
  remove(
    model: Model,
    approvedDigest: string,
    signal: AbortSignal,
  ): Promise<void>;
}
function check(model: Model) {
  if (!registry.includes(model))
    throw new InferenceError("Unregistered revision.");
}
export class Ollama implements Provider, BenchmarkPort {
  readonly capabilities = { ...capabilities, embeddings: true };
  async embed(input: readonly string[], signal: AbortSignal) {
    if (
      !input.length ||
      input.length > 8 ||
      input.some((s) => !s.trim() || Buffer.byteLength(s) > 240)
    )
      throw new InferenceError("Invalid embedding batch.");
    const tags = await this.list("tags", signal);
    const { name, digest, dimensions, context } = embeddingModel;
    if (!tags.some((item) => item.name === name && item.digest === digest))
      throw new InferenceError("Verified local all-minilm:22m required.");
    const result = await this.json("embed", signal, {
      model: name,
      input,
      truncate: false,
      options: { num_ctx: context },
      keep_alive: "1m",
    });
    signal.throwIfAborted();
    return z
      .object({
        model: z.literal(name),
        embeddings: z
          .array(z.array(z.number().finite()).length(dimensions))
          .length(input.length),
      })
      .parse(result).embeddings;
  }
  constructor(private readonly request: Requester = fetch) {}
  private async api(
    path: string,
    signal: AbortSignal,
    body?: object,
    timeout = 10000,
  ) {
    signal.throwIfAborted();
    const response = await this.request("http://127.0.0.1:11434/api/" + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      redirect: "error",
      credentials: "omit",
      ...(body
        ? {
            method: path === "delete" ? "DELETE" : "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    if (!response.ok) {
      const message = await limited(response, 65536);
      if (
        /out of memory|requires more system memory|allocate memory/i.test(
          message.toString(),
        )
      )
        throw new InferenceError(
          "Insufficient memory. Unload unused models or choose a smaller model.",
        );
      throw new InferenceError(
        "Ollama " + path + " failed (HTTP " + response.status + ").",
      );
    }
    return response;
  }
  private async json(path: string, signal: AbortSignal, body?: object) {
    return JSON.parse(
      (await limited(await this.api(path, signal, body))).toString(),
    ) as unknown;
  }
  private async list(path: "tags" | "ps", signal: AbortSignal) {
    const data = local.parse(await this.json(path, signal));
    return data.models.map(({ name, digest, remote_host, remote_model }) => ({
      name,
      digest: remote_host || remote_model ? "blocked-remote" : digest,
    }));
  }
  async inspect(signal: AbortSignal) {
    const { version } = z
      .object({ version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+[-.\w]*$/) })
      .parse(await this.json("version", signal));
    return {
      version,
      installed: await this.list("tags", signal),
      running: await this.list("ps", signal),
    };
  }
  private async verify(model: Model, signal: AbortSignal) {
    check(model);
    if (!available(model, await this.list("tags", signal)))
      throw new InferenceError(
        "Local revision missing or digest mismatch. Inference blocked.",
      );
  }
  async install(
    model: Model,
    free: number | null,
    consent: boolean,
    signal: AbortSignal,
    report: Output,
    replaceDigest?: string,
  ) {
    check(model);
    const items = await this.list("tags", signal);
    if (available(model, items)) return;
    const existing = items.find((m) => m.name === model.name);
    if (
      existing &&
      (!/^[a-f0-9]{64}$/.test(existing.digest) ||
        existing.digest !== replaceDigest)
    )
      throw new InferenceError("Existing model differs; replacement blocked.");
    if (consent !== true)
      throw new InferenceError("Download approval required.");
    if (
      free === null ||
      !Number.isSafeInteger(free) ||
      free < requiredDisk(model)
    )
      throw new InferenceError("Insufficient or unknown disk space.");
    const manifest = await this.request(model.source, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (
      !manifest.ok ||
      createHash("sha256")
        .update(await limited(manifest, 65536))
        .digest("hex") !== model.digest
    )
      throw new InferenceError(
        "Registry revision could not be verified. No pull started.",
      );
    const current = (await this.list("tags", signal)).find(
      (m) => m.name === model.name,
    );
    if (current?.digest !== existing?.digest)
      throw new InferenceError("Model changed since approval.");
    const stream = await this.api(
      "pull",
      signal,
      { model: model.name, stream: true },
      3600000,
    );
    for await (const item of frames(stream, signal)) {
      const p = progress.parse(item);
      if (p.status === "success") {
        await this.verify(model, signal);
        return;
      }
      report(
        p.total && p.completed !== undefined
          ? "Layer " +
              Math.min(100, Math.floor((100 * p.completed) / p.total)) +
              "%"
          : "Preparing or verifying model",
      );
    }
    throw new InferenceError(
      "Incomplete download. Retry to reuse available layers.",
    );
  }
  async chat(
    model: Model,
    messages: readonly ChatMessage[],
    signal: AbortSignal,
    onToken: Output,
    format?: "json" | Record<string, unknown>,
  ) {
    check(model);
    if (
      !model.capabilities.chat ||
      messages.at(-1)?.role !== "user" ||
      messages.length > 10 ||
      messages.reduce((n, m) => n + Buffer.byteLength(m.content) + 16, 0) > 1536
    )
      throw new InferenceError(
        "Chat exceeds the local context budget. Shorten the prompt or selection.",
      );
    await this.verify(model, signal);
    const response = await this.api(
      "chat",
      signal,
      {
        model: model.name,
        messages,
        ...(format ? { format } : {}),
        stream: true,
        keep_alive: "5m",
        options: { num_ctx: model.context, num_predict: 384, temperature: 0 },
      },
      180000,
    );
    const frame = z.object({
      message: z.object({ role: z.literal("assistant"), content: z.string() }),
      done: z.boolean(),
      done_reason: z.string().optional(),
    });
    let size = 0;
    for await (const raw of frames(response, signal)) {
      const item = frame.parse(raw);
      signal.throwIfAborted();
      const text = item.message.content;
      size += text.length;
      if (size > 8192)
        throw new InferenceError("Chat output exceeded the limit.");
      if (text) onToken(text);
      signal.throwIfAborted();
      if (item.done && size)
        return { truncated: item.done_reason === "length" };
      if (item.done) break;
    }
    throw new InferenceError("Incomplete chat stream. Retry the message.");
  }
  async infill(model: Model, input: Infill, signal: AbortSignal) {
    check(model);
    const { prefix, suffix, multiline } = input;
    if (
      !model.capabilities.fim ||
      !prefix.trim() ||
      Buffer.byteLength(prefix) + Buffer.byteLength(suffix) > 1856 ||
      prefix.includes("<|") ||
      suffix.includes("<|")
    )
      throw new InferenceError("Unsupported or oversized completion input.");
    await this.verify(model, signal);
    const metadata = z
      .object({
        capabilities: z.array(z.string()),
        remote_host: z.string().optional(),
        remote_model: z.string().optional(),
      })
      .parse(await this.json("show", signal, { model: model.name }));
    if (
      metadata.remote_host ||
      metadata.remote_model ||
      !metadata.capabilities.includes("insert")
    )
      throw new InferenceError(
        "The installed model does not support local insertion.",
      );
    const stop = multiline ? ["\n\n"] : ["\n"];
    const boundary = suffix.match(/^(?:[^\n]+|\n[^\n]+)/)?.[0];
    if (boundary?.trim() && boundary.length >= 2) stop.push(boundary);
    const stream = await this.api(
      "generate",
      signal,
      {
        model: model.name,
        prompt: prefix,
        suffix: suffix || "\n",
        stream: true,
        keep_alive: "5m",
        options: {
          num_ctx: model.context,
          num_predict: multiline ? 80 : 40,
          temperature: 0,
          stop,
        },
      },
      10000,
    );
    let result = "";
    for await (const item of frames(stream, signal)) {
      const t = token.parse(item);
      result += t.response;
      if (result.length > 2048)
        throw new InferenceError("Completion too long.");
      if (t.done) return result;
    }
    throw new InferenceError("Incomplete insertion.");
  }
  async generate(
    model: Model,
    prompt: string,
    signal: AbortSignal,
    onToken: Output,
  ) {
    if (!prompt.trim() || Buffer.byteLength(prompt) > 1536)
      throw new InferenceError("Enter a prompt of 1 to 1536 bytes.");
    await this.verify(model, signal);
    const stream = await this.api(
      "generate",
      signal,
      {
        model: model.name,
        prompt,
        stream: true,
        keep_alive: "5m",
        options: { num_ctx: model.context, num_predict: 128, temperature: 0 },
      },
      180000,
    );
    let received = false;
    for await (const item of frames(stream, signal)) {
      const t = token.parse(item);
      if (t.response) {
        received = true;
        onToken(t.response);
        signal.throwIfAborted();
      }
      if (t.done && received)
        return {
          truncated: t.done_reason === "length",
          loadNs: t.load_duration,
          prefillTokens: t.prompt_eval_count,
          prefillNs: t.prompt_eval_duration,
          generatedTokens: t.eval_count,
          generationNs: t.eval_duration,
        };
      if (t.done) break;
    }
    throw new InferenceError("Incomplete or empty generation.");
  }
  async remove(model: Model, approvedDigest: string, signal: AbortSignal) {
    check(model);
    if (approvedDigest !== model.digest)
      throw new InferenceError("Deletion requires approval for this revision.");
    if (available(model, await this.list("ps", signal)))
      throw new InferenceError("Unload this model before deleting it.");
    await this.verify(model, signal);
    const response = await this.api("delete", signal, { model: model.name });
    await response.body?.cancel();
    if (available(model, await this.list("tags", signal)))
      throw new InferenceError("Deletion could not be verified.");
  }
  async unload(model: Model, signal: AbortSignal) {
    await this.verify(model, signal);
    z.object({ done: z.literal(true) }).parse(
      await this.json("generate", signal, {
        model: model.name,
        stream: false,
        keep_alive: 0,
      }),
    );
  }
  async run(input: Parameters<BenchmarkPort["run"]>[0], signal: AbortSignal) {
    const m = registry.find(
      (m) =>
        m.digest === input.modelRevision &&
        m.context === input.contextTokens &&
        m.quantization === input.quantization &&
        m.backend === input.backend,
    );
    if (!m || input.hardware.host !== "local")
      throw new InferenceError("Benchmark configuration mismatch.");
    const start = performance.now();
    let first: number | undefined;
    const t = await this.generate(
      m,
      "Write a short Python function that adds two integers.",
      signal,
      () => {
        first ??= performance.now();
      },
    );
    const rate = (n: number | undefined, d: number | undefined) => {
      if (n === undefined || n === 0 || !d)
        throw new InferenceError("Benchmark timing unavailable.");
      return (n * 1e9) / d;
    };
    if (first === undefined || t.loadNs === undefined)
      throw new InferenceError("Benchmark incomplete.");
    return {
      ttftMs: first - start,
      loadMs: t.loadNs / 1e6,
      prefillTokensPerSecond: rate(t.prefillTokens, t.prefillNs),
      generationTokensPerSecond: rate(t.generatedTokens, t.generationNs),
      peakRamBytes: null,
      peakVramBytes: null,
    };
  }
}
