export interface Transfer {
  name: string;
  completed: number;
  total: number | null;
  bytesPerSecond: number | null;
  remainingSeconds: number | null;
}
export function meter(
  name: string,
  total: number | null,
  report: (p: Transfer) => void,
  now = () => performance.now(),
) {
  let previous = -1,
    start = 0,
    baseline = 0,
    samples = 0;
  return (completed: number) => {
    const time = now();
    if (
      !Number.isSafeInteger(completed) ||
      completed < 0 ||
      completed < previous ||
      (total !== null && completed > total)
    )
      throw new Error("Invalid transfer count");
    if (completed === previous) return;
    if (previous < 0) {
      start = time;
      baseline = completed;
    }
    previous = completed;
    samples++;
    const rate =
      samples >= 4 && time - start >= 3000
        ? ((completed - baseline) * 1000) / (time - start)
        : null;
    report({
      name,
      completed,
      total,
      bytesPerSecond: rate,
      remainingSeconds:
        total !== null && rate && completed < total
          ? Math.ceil((total - completed) / rate)
          : null,
    });
  };
}

export function layers(
  name: string,
  manifest: Buffer,
  report: (p: Transfer) => void,
) {
  const data = JSON.parse(manifest.toString("utf8")) as {
    config: { digest: string; size: number };
    layers: { digest: string; size: number }[];
  };
  const entries = new Map<string, { size: number; completed: number }>();
  for (const layer of [data.config, ...data.layers]) {
    if (
      !/^sha256:[a-f0-9]{64}$/.test(layer.digest) ||
      !Number.isSafeInteger(layer.size) ||
      layer.size < 0
    )
      throw new Error("Invalid layer");
    if (
      entries.has(layer.digest) &&
      entries.get(layer.digest)?.size !== layer.size
    )
      throw new Error("Conflicting layers");
    entries.set(layer.digest, { size: layer.size, completed: 0 });
  }
  const total = Array.from(entries.values()).reduce((n, e) => n + e.size, 0);
  if (!Number.isSafeInteger(total) || !total)
    throw new Error("Unknown layer size");
  // Ollama includes cached bytes in its cumulative layer counts. Keep them
  // separate from network throughput. Never extrapolate a cross-layer ETA.
  const rates = new Map<string, ReturnType<typeof meter>>();
  return (digest: string, completed: number) => {
    const layer = entries.get(digest);
    if (
      !layer ||
      !Number.isSafeInteger(completed) ||
      completed < 0 ||
      completed > layer.size
    )
      throw new Error("Unexpected model layer");
    if (completed < layer.completed) return;
    layer.completed = completed;
    if (!rates.has(digest))
      rates.set(
        digest,
        meter(name, layer.size, (sample) => {
          const resolved = Array.from(entries.values()).reduce(
            (n, e) => n + e.completed,
            0,
          );
          report({
            ...sample,
            completed: resolved,
            total,
            remainingSeconds:
              total - resolved === layer.size - completed
                ? sample.remainingSeconds
                : null,
          });
        }),
      );
    rates.get(digest)!(completed);
  };
}
