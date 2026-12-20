export type Embed = (
  inputs: readonly string[],
  signal: AbortSignal,
) => Promise<number[][]>;
export type Vector = { line: number; values: Float32Array };

export function normalize(values: number[]) {
  if (values.length !== 384 || !values.every(Number.isFinite))
    throw new Error("Invalid embedding");
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || !norm) throw new Error("Invalid norm");
  return Float32Array.from(values, (x) => x / norm);
}

// Sample contiguous lines at regular intervals, with a separate byte cap per sample.
export async function encode(
  text: string,
  embed: Embed,
  signal: AbortSignal,
): Promise<Vector[]> {
  const lines = text.split(/\r?\n/);
  const chunks: { line: number; text: string }[] = [];
  let next = 0;
  for (let part = 0; part < 4; part++) {
    let i = Math.max(next, Math.floor((lines.length * part) / 4));
    while (i < lines.length && !lines[i]!.trim()) i++;
    if (i >= lines.length) break;
    const line = i + 1;
    let sample = "";
    for (; i < lines.length; i++) {
      const candidate = (sample ? sample + "\n" : "") + lines[i]!;
      if (Buffer.byteLength(candidate) > 240) {
        if (!sample) {
          for (const c of candidate.trimStart()) {
            if (Buffer.byteLength(sample + c) > 240) break;
            sample += c;
          }
          i++;
        }
        break;
      }
      sample = candidate;
    }
    if (sample.trim()) chunks.push({ line, text: sample });
    next = i;
  }
  if (!chunks.length) return [];
  const vectors = await embed(
    chunks.map((c) => c.text),
    signal,
  );
  signal.throwIfAborted();
  if (vectors.length !== chunks.length) throw new Error("Invalid batch");
  return chunks.map(({ line }, i) => ({
    line,
    values: normalize(vectors[i]!),
  }));
}

export function nearest(vectors: Vector[], query: Float32Array) {
  let similarity = -1,
    line = 1;
  for (const v of vectors) {
    let sum = 0;
    for (let i = 0; i < query.length; i++) sum += v.values[i]! * query[i]!;
    if (sum > similarity) {
      similarity = sum;
      line = v.line;
    }
  }
  return { similarity, line };
}
