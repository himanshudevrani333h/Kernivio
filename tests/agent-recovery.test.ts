import { it, expect, vi } from "vitest";
import {
  registry,
  MiB,
  LocalRouter,
  recommend,
  reportedFacts,
  nativeTools,
  nativeReply,
  verifyRoles,
  roleProof,
  type RoleProof,
  type Online,
} from "../packages/inference-core/src/index";
import {
  probeAgent,
  modelTurn,
  runAgent,
} from "../packages/agent-core/src/index";
import {
  readinessFor,
  implementationRequest,
} from "../apps/vscode-extension/src/modes";
import { request } from "../apps/vscode-extension/src/panel";
import type { Capability } from "../packages/hardware-profiler/src";
const small = registry[0]!,
  big = registry[1]!;
const ample = () => ({ total: 16384 * MiB, free: 8192 * MiB });
const signal = new AbortController().signal;
const version = "0.40.25";
const expected: Online = {
  status: "online",
  installed: [small.digest, big.digest],
  running: [],
  version,
  rejected: 0,
  ownership: "unknown",
  executableHint: false,
  modelDirectoryHint: false,
};
const inventory = { installed: [small, big], running: [], version };
const context = { trusted: true, remote: false, folder: true, offline: false };
function proof(strategy: "structured" | "native" | null = null): RoleProof {
  return {
    digest: big.digest,
    runtimeVersion: version,
    chat: true,
    agent: !!strategy,
    autocomplete: true,
    vision: false,
    embeddings: false,
    firstTokenMs: 60,
    responseMs: 70,
    insertionMs: 10,
    evidence: { strategy, elapsedMs: 20, code: true, failures: [] },
  };
}
const scripted = [
  { plan: "Inspect, update and test." },
  { tool: "list", root: 0 },
  { tool: "read", root: 0, path: "count.ts" },
  {
    tool: "patch",
    root: 0,
    path: "count.ts",
    original: "return 1;",
    replacement: "return 2;",
  },
  { tool: "test", root: 0, task: "count.test.js" },
  { answer: "2 tests passed" },
];
function provider(tools: boolean) {
  let index = 0;
  const decide = () => JSON.stringify(scripted[index++ % scripted.length]);
  return {
    inspect: vi.fn(async () => inventory),
    infill: async () => "a+b",
    embed: async () => [],
    describeImage: async () => "",
    modelInfo: vi.fn(async () => ({
      completion: true,
      insert: true,
      tools,
      context: 32768,
      quantization: "matched" as const,
    })),
    toolAction: vi.fn(async () => decide()),
    chat: vi.fn(
      async (
        _model: unknown,
        _messages: unknown,
        s: AbortSignal,
        emit: (text: string) => void,
        format?: unknown,
      ) => {
        emit(
          !format
            ? "READY"
            : JSON.stringify(format).includes('"code"')
              ? '{"code":"return a + b;"}'
              : decide(),
        );
        s.throwIfAborted();
        return { truncated: false };
      },
    ),
  };
}
for (const kind of ["native", "structured"] as const)
  it("checks code and successive synthetic actions using " + kind, async () => {
    const client = provider(kind === "native");
    const { proof: p } = await verifyRoles(client, expected, big, signal, {
      memory: ample,
      agent: probeAgent,
    });
    expect(p.evidence?.strategy).toBe(kind);
    expect(p.agent).toBe(true);
    expect(client.toolAction).toHaveBeenCalledTimes(kind === "native" ? 5 : 0);
  });
it("rejects forged tool requests and non-matching arguments", async () => {
  const allowed = nativeTools(
    modelTurn({
      mode: "agent",
      step: 2,
      task: "Example",
      observation: "",
      history: [],
      plan: "read",
    }).format!,
  );
  const call = (name: string, args: object) =>
    nativeReply(
      {
        done: true,
        message: {
          role: "assistant",
          tool_calls: [{ function: { name, arguments: args } }],
        },
      },
      allowed,
    );
  expect(JSON.parse(call("list", {}))).toEqual({ tool: "list", root: 0 });
  expect(() => call("list", { root: 2 })).toThrow();
  expect(() => call("other", {})).toThrow();
  expect(() => call("patch", { path: "extra" })).toThrow();
  let i = 0;
  await expect(
    probeAgent(async () =>
      JSON.stringify(
        i++ === 2
          ? { tool: "read", root: 1, path: "count.ts" }
          : scripted[i - 1],
      ),
    ),
  ).rejects.toThrow();
});
it("uses bounded retry after a transient invalid response and never stores prompts", async () => {
  const client = provider(false);
  const run = vi
    .fn(probeAgent)
    .mockRejectedValueOnce(new SyntaxError("private path"));
  const { proof: p } = await verifyRoles(client, expected, big, signal, {
    memory: ample,
    agent: run,
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(p.agent).toBe(true);
  expect(p.evidence?.failures[0]?.reason).toBe("invalid");
  expect(JSON.stringify(p)).not.toContain("private path");
});
it("distinguishes an unresponsive model, keeps controlled edits and requires fresh verification", async () => {
  const { proof: p } = await verifyRoles(
    provider(false),
    expected,
    big,
    signal,
    { memory: ample, attemptMs: 25, agent: () => new Promise(() => {}) },
  );
  expect(p.agent).toBe(false);
  expect(p.evidence?.failures.map((x) => x.reason)).toEqual([
    "timeout",
    "timeout",
  ]);
  const m = readinessFor({ ...context, proof: p, agent: p });
  expect(m.agent.code).toBe("timeout");
  expect(m.edit.reason).toContain("Selection only");
  expect(m.plan.state).toBe("Available");
  expect(
    readinessFor({ ...context, proof: p, agent: proof("structured") }).agent
      .state,
  ).toBe("Available");
});
it("does not treat declared metadata, a failed native call or a stale proof as tool authorization", async () => {
  const facts = reportedFacts(
    {
      capabilities: ["completion", "tools"],
      details: { quantization_level: "other" },
      modelfile: "private",
    },
    "Q4_K_M",
  );
  expect(facts.quantization).toBe("mismatch");
  expect(JSON.stringify(facts)).not.toContain("private");
  const client = provider(true);
  client.toolAction.mockRejectedValue(Error("runtime failure"));
  const result = await verifyRoles(client, expected, big, signal, {
    memory: ample,
    agent: async () => false,
  });
  expect(result.proof.agent).toBe(false);
  const legacy = { ...proof("native"), evidence: undefined };
  expect(
    readinessFor({ ...context, proof: legacy, agent: legacy }).agent.state,
  ).not.toBe("Available");
  expect(roleProof.safeParse({ ...proof(), agent: true }).success).toBe(false);
  expect(
    readinessFor({ ...context, proof: proof("native"), agentChanged: true })
      .agent.code,
  ).toBe("changed");
});
it("blocks unsupported model metadata without sending tool requests", async () => {
  const client = provider(true);
  client.modelInfo.mockResolvedValue({
    ...(await client.modelInfo()),
    completion: false,
  });
  const result = await verifyRoles(client, expected, big, signal, {
    memory: ample,
    agent: probeAgent,
  });
  expect(result.proof.evidence?.failures[0]?.reason).toBe("unsupported");
  expect(client.toolAction).not.toHaveBeenCalled();
});
for (const [platform, architecture, unified] of [
  ["darwin", "arm64", true],
  ["darwin", "x64", null],
  ["linux", "x64", null],
  ["win32", "x64", null],
] as const) {
  it(
    "simulated " +
      platform +
      "/" +
      architecture +
      " prioritizes verified agent over a warm chat-only model",
    () => {
      const h: Capability = {
        platform,
        architecture,
        unified,
        host: "local",
        ramBytes: ample().total,
        freeBytes: ample().free,
        cpu: null,
        threads: 8,
        gpus: null,
        power: null,
        homeDiskFreeBytes: null,
      };
      const choices = recommend(
        h,
        { ...inventory, running: [small] },
        {},
        undefined,
        "agent",
        [proof("native")],
      );
      expect(choices[0]?.route.model).toBe(big);
      expect(choices[0]?.downloadBytes).toBe(0);
      expect(
        recommend(h, inventory, {}, undefined, "agent", [
          { ...proof("native"), runtimeVersion: "old" },
        ]).some((s) => s.verified),
      ).toBe(false);
      const limited = { ...h, freeBytes: 1200 * MiB };
      expect(
        recommend(limited, inventory, {}, undefined, "agent", [
          proof("native"),
        ]).map((i) => i.route.model),
      ).toEqual([small]);
      expect(
        recommend(
          { ...h, freeBytes: 100 * MiB },
          inventory,
          {},
          undefined,
          "agent",
        ),
      ).toEqual([]);
    },
  );
}
it("separates modes, trust, failed verification, memory, connection and host sessions", () => {
  const p = proof("native");
  const ok = { ...context, proof: p, agent: p };
  expect(Object.keys(readinessFor(ok))).toEqual([
    "ask",
    "plan",
    "edit",
    "agent",
    "debug",
  ]);
  expect(readinessFor({ ...ok, trusted: false }).agent.code).toBe("trust");
  expect(readinessFor({ ...ok, offline: true }).agent.code).toBe("offline");
  expect(readinessFor({ ...ok, memory: true }).agent.code).toBe("memory");
  expect(readinessFor({ ...ok, folder: false }).agent.code).toBe("workspace");
  expect(readinessFor(context).agent.code).toBe("setup");
  expect(readinessFor(ok).agent.state).toBe("Available");
  expect(readinessFor({ ...ok, agent: proof() }).agent.code).toBe("untested");
});
it("keeps the reviewed request and plan and refuses message-supplied authority", () => {
  expect(
    implementationRequest("Write a test", "**Proposed plan**\nAdd a fixture"),
  ).toEqual({ task: "Write a test", plan: "Add a fixture" });
  expect(() => implementationRequest("task", "x".repeat(1025))).toThrow();
  expect(
    request.safeParse({
      type: "implement",
      turn: 0,
      revision: "bad",
      approved: true,
      plan: "changed",
    }).success,
  ).toBe(false);
});

it("retries one malformed sequential decision without dispatching it", async () => {
  const invoke = vi.fn(async () => ({
    tool: "list",
    status: "observed" as const,
    text: "file.ts",
  }));
  const result = await runAgent({
    task: "Inspect",
    approvedPlan: "List",
    mode: "agent",
    signal,
    sequential: true,
    invoke,
    activity: () => {},
    decide: async (turn) =>
      turn.step === 2
        ? JSON.stringify({ answer: "Observed one file" })
        : turn.retryInvalid
          ? JSON.stringify({ tool: "list", root: 0 })
          : "{bad",
  });
  expect(result.reason).toBe("failed"); // No implementation was made.
  expect(invoke).toHaveBeenCalledTimes(1);
  const decide = vi.fn(async () => JSON.stringify({ tool: "list", root: 1 }));
  const denied = await runAgent({
    task: "Inspect",
    approvedPlan: "List",
    mode: "agent",
    signal,
    sequential: true,
    invoke,
    activity: () => {},
    decide,
  });
  expect(denied.reason).toBe("invalid");
  expect(decide).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(1);
});
it("ranks an exact benchmark as a hint and current verification above the sample", () => {
  const h: Capability = {
    platform: "darwin",
    architecture: "arm64",
    unified: true,
    host: "local",
    ramBytes: ample().total,
    freeBytes: ample().free,
    cpu: null,
    threads: 8,
    gpus: null,
    power: null,
    homeDiskFreeBytes: null,
  };
  const live = { ...inventory, running: [small] };
  expect(recommend(h, live, {}, undefined, "agent")[0]).toMatchObject({
    verified: false,
    sampled: true,
    route: { model: big },
  });
  const measured = { ...proof("structured"), digest: small.digest };
  expect(
    recommend(h, live, {}, undefined, "agent", [measured])[0]?.route.model,
  ).toBe(small);
  expect(
    recommend(h, { ...live, version: "unknown" }, {}, undefined, "agent").some(
      (c) => c.sampled,
    ),
  ).toBe(false);
});

it("uses real observations to narrow next steps for a new TypeScript project", async () => {
  const task = "Create a TypeScript utility. Write tests and run them.";
  const decisions = [
    { tool: "list", root: 0 },
    { tool: "read", root: 0, path: "README.md" },
    {
      tool: "create",
      root: 0,
      path: "sum.ts",
      content: "export function sum(a:number,b:number){return a+b;}",
    },
    {
      tool: "create",
      root: 0,
      path: "sum.test.cjs",
      content: "require('./sum.ts')",
    },
    { tool: "test", root: 0, task: "sum.test.cjs" },
    { answer: "One passed" },
  ];
  const actions: string[] = [];
  const result = await runAgent({
    task,
    mode: "agent",
    signal,
    sequential: true,
    approvedPlan: "Inspect, create a utility, write tests and run them.",
    activity: () => {},
    decide: async (turn) => {
      const { prompt, format } = modelTurn(turn);
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(1500);
      const tools = nativeTools(format);
      actions.push(tools[0]!.function.name);
      if (turn.step === 3)
        expect(prompt).toContain("Plan: Inspect, create a utility");
      if (turn.step === 4) {
        expect(prompt).toContain("export function sum");
        expect(prompt).toContain("const { sum } = require('./sum.ts');");
        expect(prompt).toContain("const test = require('node:test');");
        expect(tools[0]?.function.parameters.properties.path).toMatchObject({
          const: "sum.test.cjs",
        });
      }
      if (turn.step === 5)
        expect(tools[0]?.function.parameters.properties.task).toMatchObject({
          const: "sum.test.cjs",
        });
      return JSON.stringify(decisions[turn.step - 1]);
    },
    invoke: async (raw) => {
      const { tool } = JSON.parse(raw);
      if (tool === "test")
        return { tool, status: "executed", text: "pass", tests: 1, exit: 0 };
      if (tool === "create")
        return { tool, status: "changed", text: "Applied" };
      return {
        tool,
        status: "observed",
        text: tool === "list" ? "README.md" : "New project",
      };
    },
  });
  expect(actions).toEqual([
    "list",
    "read",
    "create",
    "create",
    "test",
    "finish",
  ]);
  expect(result).toMatchObject({ reason: "finished", edits: 2, passed: 1 });
});

it("offers only a planning context when a CPU-only laptop cannot fit the agent context", () => {
  const h: Capability = {
    platform: "linux",
    architecture: "x64",
    unified: null,
    host: "local",
    ramBytes: 8192 * MiB,
    freeBytes: 1038 * MiB,
    cpu: null,
    threads: 4,
    gpus: [],
    power: null,
    homeDiskFreeBytes: null,
  };
  expect(recommend(h, inventory, {}, undefined, "agent")).toHaveLength(0);
  expect(recommend(h, inventory, {}, undefined, "plan")[0]?.route.context).toBe(
    1024,
  );
});
it("keeps the separately verified Agent assignment scoped to the verifying window and task", async () => {
  const client = {
    inspect: async () => inventory,
    chat: vi.fn(async () => ({ truncated: false })),
    infill: async () => "",
  };
  const make = () =>
    new LocalRouter(
      client,
      () => ({ pin: small.digest }),
      () => ({ total: 16384 * MiB, free: 1800 * MiB }),
    );
  const first = make(),
    second = make();
  first.authorize = second.authorize = (task) =>
    task === "chat" ? small.digest : big.digest;
  first.agentAssignment = () => big.digest;
  const input = [{ role: "user" as const, content: "synthetic" }];
  await first.chat("agent", input, signal, () => {});
  expect(first.last).toMatchObject({ context: 2048, model: big });
  await first.chat("chat", input, signal, () => {});
  expect(first.last?.model).toEqual(small);
  await expect(second.chat("agent", input, signal, () => {})).rejects.toThrow(
    "Verify the selected model",
  );
  expect(client.chat).toHaveBeenCalledTimes(2);
});
