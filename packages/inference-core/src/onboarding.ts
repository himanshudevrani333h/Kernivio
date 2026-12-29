import { storagePaths } from "./storage.js";
import type { Transfer } from "./transfers.js";
import type { ManagedRuntime, InstallRequest } from "./managed.js";
import { revision } from "./discovery.js";
import {
  roleProof,
  VerificationError,
  verifyRoles,
  type Checks,
} from "./verification.js";
import type { Ollama } from "./index.js";
import { randomUUID } from "node:crypto";
import {
  capability,
  profile,
  type Capability,
} from "@kernivio/hardware-profiler";
import { z } from "zod";
import { discoverRuntime, runtimeSnapshot, type Inspect } from "./discovery.js";
import { estimatedBytes, MiB, registry } from "./registry.js";

const base = {
  version: z.literal(1),
  operationId: z.uuid(),
  updatedAt: z.number().int().nonnegative().max(8640000000000000),
};
const localHardware = capability.refine((p) => p.host === "local");
const current = { ...base, version: z.literal(2), hardware: localHardware };
const selected = {
  ...current,
  version: z.literal(3),
  runtime: runtimeSnapshot.refine((r) => r.status === "online"),
  choice: revision,
  provisioned: z.boolean().optional(),
};
const checkpoint = z.discriminatedUnion("phase", [
  z.strictObject({
    ...current,
    version: z.literal(4),
    phase: z.literal("provisioning"),
    runtime: runtimeSnapshot,
    targetDigest: revision,
    paths: storagePaths,
    stage: z.enum(["runtime", "models"]),
    status: z.enum(["working", "failed", "cancelled", "installed"]),
    bytes: z.number().int().nonnegative().nullable(),
    total: z.number().int().positive().nullable(),
  }),
  z.strictObject({ ...selected, phase: z.literal("verifying") }),
  z.strictObject({
    ...selected,
    phase: z.literal("evaluated"),
    proof: roleProof,
  }),
  z.strictObject({
    ...selected,
    phase: z.literal("verification_stopped"),
    reason: z.enum(["changed", "pressure", "failed", "cancelled"]),
  }),
  z.strictObject({ ...current, phase: z.literal("runtime_detection") }),
  z.strictObject({ ...current, phase: z.literal("runtime_cancelled") }),
  z.strictObject({
    ...current,
    phase: z.literal("discovered"),
    runtime: runtimeSnapshot,
  }),
  z.strictObject({ ...base, phase: z.literal("hardware_scanning") }),
  z.strictObject({
    ...base,
    phase: z.literal("hardware_assessment"),
    hardware: localHardware,
  }),
  z.strictObject({
    ...base,
    phase: z.literal("memory_checked"),
    hardware: localHardware,
  }),
  z.strictObject({
    ...base,
    phase: z.enum(["failed", "cancelled"]),
    hardware: localHardware.optional(),
  }),
]);

export type OnboardingState = z.infer<typeof checkpoint>;
export function parseCheckpoint(value: unknown): OnboardingState {
  const result = checkpoint.safeParse(value);
  if (!result.success) throw new Error("Invalid setup checkpoint");
  const state = result.data;
  if (
    "choice" in state &&
    (state.runtime.status !== "online" ||
      !state.runtime.installed.includes(state.choice) ||
      !registry.some((model) => model.digest === state.choice) ||
      ("proof" in state &&
        (state.choice !== state.proof.digest ||
          state.runtime.version !== state.proof.runtimeVersion)))
  )
    throw new Error("Invalid setup checkpoint");
  return result.data;
}

// A cold start must fit entirely in available RAM. Never add shared or
// dedicated GPU memory or assume an inference backend from a device label.
export function assessMemory(hardware: Capability) {
  const { ramBytes, freeBytes } = localHardware.parse(hardware);
  const minimumBytes = Math.min(
    ...registry.map(
      (model) => estimatedBytes(model, model.context) + 384 * MiB,
    ),
  );
  if (ramBytes === null || freeBytes === null)
    return { result: "unknown", minimumBytes } as const;
  if (ramBytes < minimumBytes)
    return { result: "limited", minimumBytes } as const;
  if (freeBytes < minimumBytes)
    return { result: "pressure", minimumBytes } as const;
  return { result: "candidate", minimumBytes } as const;
}

const stages = [
  "System analysis",
  "Hardware compatibility assessment",
  "Existing runtime detection",
  "Personalized model recommendation",
  "Storage configuration",
  "Runtime installation or configuration",
  "Model downloads",
  "Final inference verification",
] as const;

export type OnboardingStep = {
  name: (typeof stages)[number];
  reason?: string;
  status:
    | "pending"
    | "in progress"
    | "completed"
    | "failed"
    | "cancelled"
    | "paused"
    | "skipped"
    | "action required";
};

// A stored running phase without a live writer is an interrupted operation.
// Recompute derived facts from validated hardware instead of trusting flags.
export function setupProgress(state?: OnboardingState, live = false) {
  const steps: OnboardingStep[] = stages.map((name) => ({
    name,
    status: "pending",
  }));
  const hardware = state && "hardware" in state ? state.hardware : undefined;
  const assessment =
    state &&
    ("runtime" in state ||
      state.phase === "memory_checked" ||
      state.phase === "runtime_detection" ||
      state.phase === "runtime_cancelled")
      ? {
          ...assessMemory(state.hardware),
          ramBytes: state.hardware.ramBytes,
          freeBytes: state.hardware.freeBytes,
        }
      : undefined;
  if (state) {
    if (hardware) steps[0]!.status = "completed";
    const current = steps[hardware ? 1 : 0]!;
    switch (state.phase) {
      case "hardware_scanning":
      case "hardware_assessment":
        current.status = live ? "in progress" : "paused";
        break;
      case "failed":
      case "cancelled":
        current.status = state.phase;
        break;
      case "provisioning": {
        for (const step of steps.slice(1, 5)) step.status = "completed";
        const i = state.stage === "runtime" ? 5 : 6;
        if (i === 6) steps[5]!.status = "completed";
        steps[i]!.status =
          state.status === "working"
            ? live
              ? "in progress"
              : "paused"
            : state.status === "installed"
              ? "completed"
              : state.status;
        if (state.status === "installed") steps[7]!.status = "action required";
        break;
      }
      case "verifying":
      case "evaluated":
      case "verification_stopped":
        steps[1]!.status =
          state.phase === "verification_stopped" && state.reason === "pressure"
            ? "action required"
            : "completed";
        steps[2]!.status =
          state.phase === "verification_stopped" && state.reason === "changed"
            ? "action required"
            : "completed";
        steps[3]!.status = "completed";
        for (const [offset, reason] of [
          "Using existing storage",
          "Local runtime already available",
          "Exact revision already installed",
        ].entries()) {
          steps[4 + offset]!.status = "skipped";
          steps[4 + offset]!.reason = reason;
        }
        if (state.provisioned)
          for (const step of steps.slice(4, 7)) {
            step.status = "completed";
            delete step.reason;
          }
        steps[7]!.status =
          state.phase === "verifying"
            ? live
              ? "in progress"
              : "paused"
            : state.phase === "evaluated"
              ? state.proof.chat
                ? "completed"
                : "failed"
              : state.reason === "cancelled"
                ? "cancelled"
                : "failed";
        break;
      case "runtime_detection":
      case "runtime_cancelled":
      case "discovered":
        current.status = "action required";
        steps[2]!.status =
          state.phase === "runtime_detection"
            ? live
              ? "in progress"
              : "paused"
            : state.phase === "runtime_cancelled"
              ? "cancelled"
              : state.runtime.status === "online"
                ? "completed"
                : "action required";
        break;
      case "memory_checked":
        // Runtime/backend evidence is still required for compatibility.
        current.status = "action required";
        break;
    }
  }
  const completed = steps.filter(
    (step) => step.status === "completed" || step.status === "skipped",
  ).length;
  return {
    steps,
    completed,
    percent: (completed * 100) / steps.length,
    assessment,
    runtime: state && "runtime" in state ? state.runtime : undefined,
  };
}

export interface SetupStore {
  read(): Promise<OnboardingState | undefined>;
  exclusive<T>(
    work: (save: (state: OnboardingState) => Promise<void>) => Promise<T>,
  ): Promise<T>;
}

export type SetupEvent = {
  type: OnboardingState["phase"];
  operationId: string;
  progress: ReturnType<typeof setupProgress>;
};

export async function runPreflight(
  store: SetupStore,
  signal: AbortSignal,
  report: (event: SetupEvent) => void,
  scan: typeof profile = profile,
  inspect?: Inspect,
) {
  return store.exclusive(async (save) => {
    // Validate any existing version before replacing it. A new explicit run
    // always resamples volatile facts, including after a completed check.
    await store.read();
    const operationId = randomUUID();
    let current: OnboardingState | undefined;
    async function transition(next: OnboardingState) {
      const allowed =
        current === undefined
          ? next.phase === "hardware_scanning"
          : current.phase === "hardware_scanning"
            ? ["hardware_assessment", "cancelled", "failed"].includes(
                next.phase,
              )
            : current.phase === "hardware_assessment"
              ? ["memory_checked", "cancelled", "failed"].includes(next.phase)
              : current.phase === "memory_checked"
                ? next.phase === "runtime_detection"
                : current.phase === "runtime_detection" &&
                  ["discovered", "runtime_cancelled"].includes(next.phase);
      if (!allowed || next.operationId !== operationId)
        throw new Error("Invalid setup transition");
      current = parseCheckpoint(next);
      await save(current);
      report({
        type: current.phase,
        operationId,
        progress: setupProgress(current, true),
      });
      return current;
    }

    const stamp = () => ({
      version: 1 as const,
      operationId,
      updatedAt: Date.now(),
    });
    await transition({ ...stamp(), phase: "hardware_scanning" });
    let hardware: Capability;
    try {
      signal.throwIfAborted();
      hardware = localHardware.parse(await scan("local", signal));
      signal.throwIfAborted();
    } catch {
      return transition({
        ...stamp(),
        phase: signal.aborted ? "cancelled" : "failed",
      });
    }
    await transition({ ...stamp(), phase: "hardware_assessment", hardware });
    try {
      signal.throwIfAborted();
      assessMemory(hardware);
    } catch {
      return transition({
        ...stamp(),
        phase: signal.aborted ? "cancelled" : "failed",
        hardware,
      });
    }
    const checked = await transition({
      ...stamp(),
      phase: "memory_checked",
      hardware,
    });
    if (!inspect) return checked;
    const runtimeStep = () => ({ ...stamp(), version: 2 as const, hardware });
    await transition({ ...runtimeStep(), phase: "runtime_detection" });
    try {
      const runtime = await discoverRuntime(inspect, signal);
      signal.throwIfAborted();
      return transition({ ...runtimeStep(), phase: "discovered", runtime });
    } catch (error) {
      if (!signal.aborted) throw error;
      return transition({ ...runtimeStep(), phase: "runtime_cancelled" });
    }
  });
}

export async function verifySetup(
  store: SetupStore,
  client: Ollama,
  operationId: string,
  digest: string,
  signal: AbortSignal,
  report: (event: SetupEvent) => void,
  checks: Checks = {},
) {
  return store.exclusive(async (save) => {
    const state = await store.read();
    const model = registry.find((m) => m.digest === digest);
    if (
      !model ||
      !state ||
      !("runtime" in state) ||
      state.operationId !== operationId ||
      state.runtime.status !== "online" ||
      !state.runtime.installed.includes(model.digest)
    )
      throw new VerificationError("changed");
    signal.throwIfAborted();
    const common = {
      version: 3 as const,
      operationId: randomUUID(),
      hardware: state.hardware,
      choice: model.digest,
      provisioned:
        state.phase === "provisioning" && state.status === "installed",
      runtime: state.runtime,
    };
    async function commit(next: OnboardingState) {
      const valid = parseCheckpoint(next);
      await save(valid);
      report({
        type: valid.phase,
        operationId: valid.operationId,
        progress: setupProgress(valid, true),
      });
      return valid;
    }
    await commit({ ...common, updatedAt: Date.now(), phase: "verifying" });
    let result;
    try {
      result = await verifyRoles(client, state.runtime, model, signal, checks);
      signal.throwIfAborted();
    } catch (error) {
      const reason = signal.aborted
        ? "cancelled"
        : error instanceof VerificationError
          ? error.reason
          : "failed";
      return commit({
        ...common,
        updatedAt: Date.now(),
        phase: "verification_stopped",
        reason,
      });
    }
    return commit({
      ...common,
      updatedAt: Date.now(),
      phase: "evaluated",
      ...result,
    });
  });
}

export async function provisionSetup(
  store: SetupStore,
  manager: ManagedRuntime,
  operationId: string,
  request: InstallRequest,
  signal: AbortSignal,
  inspect: Inspect,
  report: (
    p: ReturnType<typeof setupProgress>,
    message: string,
    transfer?: Transfer,
  ) => void,
) {
  return store.exclusive(async (save) => {
    const prior = await store.read();
    if (
      !prior ||
      !("runtime" in prior) ||
      prior.operationId !== operationId ||
      request.approved !== true ||
      !registry.includes(request.model)
    )
      throw new VerificationError("changed");
    const base = {
      version: 4 as const,
      phase: "provisioning" as const,
      operationId: randomUUID(),
      paths: request.paths,
      targetDigest: request.model.digest,
      hardware: prior.hardware,
      runtime: prior.runtime,
    };
    let stage: "runtime" | "models" = "runtime",
      bytes: number | null = null,
      total: number | null = null;
    const record = (status: "working" | "installed" | "failed" | "cancelled") =>
      parseCheckpoint({
        ...base,
        status,
        stage,
        bytes,
        total,
        updatedAt: Date.now(),
      });
    const aborter = new AbortController();
    const abort = AbortSignal.any([signal, aborter.signal]);
    let pending = Promise.resolve(),
      lastSaved = 0;
    await save(record("working"));
    try {
      await manager.install(request, abort, (next, message, event) => {
        const changed = stage !== next;
        if (changed) {
          stage = next;
          bytes = null;
          total = null;
          lastSaved = 0;
        }
        if (event) {
          bytes = event.completed;
          total = event.total;
        }
        const state = record("working");
        if (changed || (bytes ?? 0) - lastSaved >= 32 * MiB) {
          lastSaved = bytes ?? 0;
          pending = pending
            .then(() => save(state))
            .catch(() => aborter.abort());
        }
        report(setupProgress(state, true), message, event);
      });
      await pending;
      abort.throwIfAborted();
      const runtime = await discoverRuntime(inspect, abort);
      if (
        runtime.status !== "online" ||
        !runtime.installed.includes(request.model.digest)
      )
        throw new VerificationError("changed");
      const state = parseCheckpoint({ ...record("installed"), runtime });
      await save(state);
      return state;
    } catch (error) {
      await pending;
      await save(record(signal.aborted ? "cancelled" : "failed"));
      throw error;
    }
  });
}
