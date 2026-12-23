import { InferenceError, MemoryPressureError } from "./registry.js";
export type Requester = typeof fetch;
export async function* frames(response: Response, signal: AbortSignal) {
  if (!response.body) throw new InferenceError("Missing response stream.");
  const reader = response.body.getReader();
  const decode = new TextDecoder("utf-8", { fatal: true });
  let pending = "",
    bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      bytes += part.value?.length ?? 0;
      if (bytes > 16 * 1024 * 1024)
        throw new InferenceError("Response limit exceeded.");
      pending += decode.decode(part.value, { stream: !part.done });
      const lines = pending.split("\n");
      pending = part.done ? "" : (lines.pop() ?? "");
      if (pending.length > 1048576)
        throw new InferenceError("Frame limit exceeded.");
      for (const line of lines) {
        if (!line.trim()) continue;
        if (line.length > 1048576)
          throw new InferenceError("Frame limit exceeded.");
        const item: unknown = JSON.parse(line);
        if (item && typeof item === "object" && "error" in item) {
          const oom =
            typeof item.error === "string" &&
            /out of memory|requires more system memory|allocate memory/i.test(
              item.error,
            );
          if (oom)
            throw new MemoryPressureError(
              "Not enough memory. Unload unused models or choose a smaller model.",
            );
          throw new InferenceError(
            "Ollama rejected the request. Check the service and retry.",
          );
        }
        yield item;
      }
      if (part.done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function limited(response: Response, limit = 2 ** 20) {
  const reader = response.body?.getReader();
  if (!reader) throw new InferenceError("Missing response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.length;
      if (size > limit) throw new InferenceError("Response limit exceeded.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
