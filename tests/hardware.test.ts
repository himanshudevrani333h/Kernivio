import { expect, it } from "vitest";
import {
  capability,
  diagnostics,
  profile,
  unifiedMemory,
  type Capability,
} from "../packages/hardware-profiler/src/index";
import {
  appleCards,
  windowsInventory,
  parseBytes,
} from "../packages/hardware-profiler/src/platform";
const base: Capability = {
  host: "local",
  platform: "linux",
  architecture: "x64",
  cpu: null,
  threads: null,
  ramBytes: null,
  freeBytes: null,
  homeDiskFreeBytes: null,
  power: null,
  unified: null,
  gpus: null,
};
const card = {
  name: "Fixture GPU",
  driver: "1",
  dedicatedBytes: 2 ** 32,
  sharedBytes: null,
  backendHint: null,
};
it("preserves adapters and never aggregates shared budgets", () => {
  const devices = windowsInventory(
    JSON.stringify({
      power: "Offline",
      cards: [
        card,
        {
          ...card,
          name: "Integrated",
          dedicatedBytes: null,
          sharedBytes: 1000,
        },
      ],
    }),
  );
  expect(devices.gpus).toHaveLength(2);
  expect(devices.power).toBe("battery");
  expect(devices.gpus?.[1]?.dedicatedBytes).toBeNull();
  expect(devices.gpus?.[0]?.dedicatedBytes).toBe(2 ** 32);
});
it("keeps unified memory in one pool", () => {
  const gpus = appleCards(
    JSON.stringify({
      SPDisplaysDataType: [{ sppci_model: "Apple fixture", serial: "discard" }],
    }),
  );
  const machine = {
    ...base,
    platform: "darwin",
    architecture: "arm64",
    unified: unifiedMemory("darwin", "arm64"),
    gpus,
    ramBytes: 2 ** 34,
  };
  expect(machine.unified).toBe(true);
  expect(capability.parse(machine).gpus?.[0]?.dedicatedBytes).toBeNull();
  expect(capability.safeParse({ ...machine, gpus: [card] }).success).toBe(
    false,
  );
  expect(JSON.stringify(machine)).not.toContain("discard");
  expect(unifiedMemory("darwin", "x64")).toBeNull();
});
it("distinguishes missing data, zero and CPU fallback", () => {
  expect(diagnostics(base).join(" ")).toContain("inventory unavailable");
  const lines = diagnostics({
    ...base,
    gpus: [],
    freeBytes: 0,
    ramBytes: 100,
    host: "remote",
  }).join(" ");
  for (const word of [
    "Remote extension host",
    "Local runtime hardware unknown",
    "No GPU",
    "CPU fallback",
    "high",
  ])
    expect(lines).toContain(word);
});
it("rejects invalid readings and identifiers", () => {
  for (const delta of [
    { serial: "private" },
    { freeBytes: -1 },
    { freeBytes: 101, ramBytes: 100 },
    { gpus: [{ ...card, uuid: "private" }] },
  ])
    expect(capability.safeParse({ ...base, ...delta }).success).toBe(false);
  expect(() => windowsInventory("not json")).toThrow();
});
it.each(["-1", "12mb", "9007199254740993", null])(
  "rejects invalid sysfs bytes %s",
  (raw) => expect(parseBytes(raw)).toBeNull(),
);
it("aborts before launching tools", async () => {
  await expect(profile("local", AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
});

it("does not promote unsupported Metal to a backend hint", () => {
  const [gpu] = appleCards(
    JSON.stringify({
      SPDisplaysDataType: [
        { _name: "fixture", spdisplays_metal: "Not Supported" },
      ],
    }),
  );
  expect(gpu?.backendHint).toBeNull();
});
it("parses sysfs byte counts without clipping at 32 bits", () => {
  expect(parseBytes("8589934592")).toBe(2 ** 33);
  expect(parseBytes("0")).toBe(0);
});
