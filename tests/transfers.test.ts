import { it, expect } from "vitest";
import {
  meter,
  layers,
  type Transfer,
} from "../packages/inference-core/src/index";
it("does not invent timing or count the cached starting point as throughput", () => {
  const reports: Transfer[] = [];
  let now = 0;
  const record = meter(
    "runtime",
    1000,
    (p) => reports.push(p),
    () => now,
  );
  for (const n of [500, 600, 700, 800]) {
    record(n);
    now += 1000;
  }
  expect(reports[0]!.bytesPerSecond).toBeNull();
  expect(reports.at(-1)).toMatchObject({
    bytesPerSecond: 100,
    remainingSeconds: 2,
  });
  expect(() => record(700)).toThrow();
  expect(() => record(1001)).toThrow();
});
it("deduplicates shared blobs and never accepts an unexpected layer", () => {
  const a = { digest: "sha256:" + "a".repeat(64), size: 20 },
    b = { digest: "sha256:" + "b".repeat(64), size: 50 };
  const events: Transfer[] = [];
  const record = layers(
    "test",
    Buffer.from(JSON.stringify({ config: a, layers: [b, b] })),
    (p) => events.push(p),
  );
  record(a.digest, 20);
  record(b.digest, 12);
  record(b.digest, 12);
  record(b.digest, 11);
  expect(events).toHaveLength(2);
  expect(events.at(-1)).toMatchObject({
    completed: 32,
    total: 70,
    remainingSeconds: null,
  });
  expect(() => record("wrong", 1)).toThrow();
});
