import { it, expect, vi } from "vitest";
import {
  InferenceQueue,
  LocalRouter,
  Ollama,
  rankLocal,
  registry,
  MiB,
  MemoryPressureError,
  type Inventory,
  type Route,
  type ChatMessage,
} from "../packages/inference-core/src/index";
const small = registry[0]!,
  large = registry[1]!;
const state: Inventory = {
  installed: [small, large],
  running: [],
  version: "1.0",
};
const ample = { total: 8192 * MiB, free: 4096 * MiB };
const tight = { ...ample, free: 1100 * MiB };
const signal = new AbortController().signal;
const input: ChatMessage[] = [{ role: "user", content: "fixture" }];
const quiet = () => {};
it("offers real performance profiles without relaxing pin, revision or RAM limits", () => {
  const warm = { ...state, running: [large] };
  expect(
    rankLocal("agent", 100, warm, ample, { profile: "fast" })[0]?.model,
  ).toBe(small);
  expect(
    rankLocal("chat", 100, state, ample, { profile: "balanced" })[0]?.model,
  ).toBe(large);
  expect(
    rankLocal("chat", 100, state, ample, {
      profile: "balanced",
      timings: { [small.digest]: 20 },
    })[0]?.model,
  ).toBe(small);
  expect(rankLocal("chat", 100, state, tight, { profile: "advanced" })).toEqual(
    [],
  );
  expect(
    rankLocal(
      "chat",
      100,
      { ...state, installed: [small, { ...large, digest: "changed" }] },
      ample,
      { profile: "advanced" },
    ),
  ).toEqual([]);
  expect(
    rankLocal("chat", 100, state, ample, {
      pin: small.digest,
      profile: "advanced",
    })[0]?.model,
  ).toBe(small);
});
it("reports rejected capacity with no prompt text and blocks missing pins before generation", async () => {
  const client = {
    inspect: async () => state,
    chat: vi.fn(async () => ({ truncated: false })),
    infill: vi.fn(async () => ""),
  };
  const router = new LocalRouter(
    client,
    () => ({}),
    () => ({ ...ample, free: 100 * MiB }),
  );
  await expect(router.chat("chat", input, signal, quiet)).rejects.toThrow(
    /100 MiB/,
  );
  expect(router.unavailable).not.toContain("fixture");
  const pinned = new LocalRouter(
    client,
    () => ({ pin: "missing" }),
    () => ample,
  );
  await expect(pinned.chat("agent", input, signal, quiet)).rejects.toThrow(
    /Preferred model/,
  );
  expect(client.chat).not.toHaveBeenCalled();
});
it("classifies by command intent and ranks verified warm candidates and measured performance", () => {
  expect(rankLocal("completion", 100, state, ample)[0]?.model).toBe(small);
  for (const task of ["plan", "agent", "edit", "review"] as const)
    expect(rankLocal(task, 100, state, ample)[0]?.model).toBe(large);
  expect(
    rankLocal("chat", 50, { ...state, running: [large] }, ample)[0]?.model,
  ).toBe(large);
  expect(
    rankLocal("chat", 50, state, ample, {
      timings: { [large.digest]: 700, [small.digest]: 6000 },
    })[0]?.model,
  ).toBe(large);
  expect(rankLocal("edit", 50, state, tight).map((r) => r.model)).toEqual([
    small,
  ]);
  expect(
    rankLocal("edit", 50, state, tight, { pin: large.digest }),
  ).toHaveLength(0);
  expect(rankLocal("edit", 50, state, ample, { pin: "missing" })).toHaveLength(
    0,
  );
  expect(
    rankLocal(
      "edit",
      50,
      { ...state, installed: [{ ...small, digest: "remote" }] },
      ample,
    ),
  ).toHaveLength(0);
  expect(rankLocal("edit", 50, state, { ...ample, free: NaN })).toHaveLength(0);
  expect(
    rankLocal(
      "edit",
      50,
      { ...state, running: [small] },
      { ...ample, free: 128 * MiB },
    ),
  ).toHaveLength(0);
});
it("avoids cold switches on task changes but respects timings and pins", () => {
  const warm = { ...state, running: [small] };
  for (const task of ["edit", "review", "plan"] as const)
    expect(rankLocal(task, 80, warm, ample)[0]?.model).toBe(small);
  expect(
    rankLocal("edit", 80, warm, ample, {
      timings: { [small.digest]: 8000, [large.digest]: 800 },
    })[0]?.model,
  ).toBe(large);
  expect(
    rankLocal("edit", 80, warm, ample, { pin: large.digest })[0]?.model,
  ).toBe(large);
});
it("distinguishes an automatic completion cache lock from a user pin", async () => {
  let pin: string | undefined;
  const provider = {
    inspect: async () => state,
    infill: vi.fn(async () => "n"),
    chat: async () => ({ truncated: false }),
  };
  const router = new LocalRouter(
    provider,
    () => ({ pin }),
    () => ample,
  );
  const request = { prefix: "return ", suffix: ";", multiline: false };
  const model = await router.completionModel(request, signal);
  await router.infill(request, signal, undefined, model.digest);
  expect(router.last).toMatchObject({ model, pinned: false });
  pin = model.digest;
  await router.infill(request, signal, undefined, model.digest);
  expect(router.last?.pinned).toBe(true);
  pin = large.digest;
  await expect(
    router.infill(request, signal, undefined, model.digest),
  ).rejects.toThrow(/Preferred model changed/);
  expect(provider.infill).toHaveBeenCalledTimes(2);
});
it("preserves the input and output budget when adapting context", () => {
  const warm = { ...state, running: [small] };
  for (const [bytes, ctx] of [
    [512, 1024],
    [513, 1536],
    [1024, 1536],
    [1025, 2048],
    [1536, 2048],
  ] as const) {
    expect(rankLocal("chat", bytes, warm, tight)[0]?.context).toBe(ctx);
  }
  expect(rankLocal("chat", 1537, warm, tight)).toHaveLength(0);
  expect(rankLocal("completion", 1857, warm, tight)).toHaveLength(0);
  expect(rankLocal("completion", 1856, warm, tight)[0]?.context).toBe(2048);
});
it("bounds backlog, prioritizes completions, preserves FIFO ties and removes cancelled jobs", async () => {
  const queue = new InferenceQueue(),
    order: number[] = [];
  let active = 0,
    peak = 0;
  const job = async (i: number) => {
    active++;
    peak = Math.max(peak, active);
    order.push(i);
    await Promise.resolve();
    active--;
  };
  let release = () => {};
  const running = queue.run(
    "chat",
    signal,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const abort = new AbortController();
  const cancelled = queue.run("completion", abort.signal, () => job(-1));
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  const jobs = Array.from({ length: 32 }, (_, i) =>
    queue.run(i % 2 ? "completion" : "embedding", signal, () => job(i)),
  );
  expect(queue.state).toEqual({ active: true, waiting: 32 });
  await expect(queue.run("edit", signal, () => job(33))).rejects.toThrow(
    /full/,
  );
  release();
  await Promise.all([running, ...jobs]);
  expect(order).toEqual([
    ...Array.from({ length: 16 }, (_, i) => i * 2 + 1),
    ...Array.from({ length: 16 }, (_, i) => i * 2),
  ]);
  expect(peak).toBe(1);
  await expect(
    queue.run("chat", signal, async () => {
      throw Error("test");
    }),
  ).rejects.toThrow("test");
  await queue.run("completion", signal, () => job(40));
  expect(order.at(-1)).toBe(40);
});
it("times out waiting work and never releases the running slot before settlement", async () => {
  vi.useFakeTimers();
  try {
    const queue = new InferenceQueue(),
      controller = new AbortController();
    let finish = () => {};
    const running = queue.run(
      "edit",
      controller.signal,
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    controller.abort();
    const timeout = expect(
      queue.run("completion", signal, async () => true),
    ).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(60001);
    await timeout;
    expect(queue.state).toEqual({ active: true, waiting: 0 });
    finish();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    vi.useRealTimers();
  }
});

function fixture(responses: Response[], pin?: string) {
  const payloads: { model: string; options: { num_ctx: number } }[] = [];
  const provider = new Ollama(async (url, options) => {
    const endpoint = new URL(String(url));
    expect(endpoint.origin).toBe("http://127.0.0.1:11434");
    expect(options?.redirect).toBe("error");
    switch (endpoint.pathname) {
      case "/api/version":
        return Response.json({ version: "0.40.25" });
      case "/api/tags":
        return Response.json({ models: state.installed });
      case "/api/ps":
        return Response.json({ models: [] });
      case "/api/chat":
        payloads.push(JSON.parse(String(options?.body)));
        return responses.shift()!;
      default:
        throw Error("Unexpected network path");
    }
  });
  return {
    payloads,
    router: new LocalRouter(
      provider,
      () => ({ pin }),
      () => ample,
    ),
  };
}
const oom = () => new Response('{"error":"out of memory"}', { status: 500 });
const ok = () =>
  new Response('{"message":{"role":"assistant","content":"ok"},"done":true}');
it("recovers once from a genuine transport OOM signature before streaming, without breaking a pin", async () => {
  const { router, payloads } = fixture([oom(), ok()], large.digest);
  const emit = vi.fn();
  await router.chat("edit", input, signal, emit);
  expect(payloads.map((p) => p.model)).toEqual([large.name, large.name]);
  expect(payloads.map((p) => p.options.num_ctx)).toEqual([2048, 1024]);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(router.last?.recovery).toBe(true);
});
it("can step down to a smaller verified model without discarding input", async () => {
  const { router, payloads } = fixture([oom(), ok()]);
  await router.chat(
    "agent",
    [{ role: "user", content: "a".repeat(1400) }],
    signal,
    quiet,
  );
  expect(payloads.map((p) => p.model)).toEqual([large.name, small.name]);
  expect(payloads.map((p) => p.options.num_ctx)).toEqual([2048, 2048]);
});
it("never retries partial output, ordinary errors or a second OOM", async () => {
  const first =
    '{"message":{"role":"assistant","content":"partial"},"done":false}\n';
  const { router, payloads } = fixture([
    new Response(first + '{"error":"allocate memory"}'),
  ]);
  const emit = vi.fn();
  await expect(
    router.chat("agent", input, signal, emit),
  ).rejects.toBeInstanceOf(MemoryPressureError);
  expect(emit).toHaveBeenCalledOnce();
  expect(payloads).toHaveLength(1);
  const ordinary = fixture([new Response("denied", { status: 403 })]);
  await expect(
    ordinary.router.chat("review", input, signal, quiet),
  ).rejects.toThrow(/403/);
  expect(ordinary.payloads).toHaveLength(1);
  const persistent = fixture([oom(), oom()]);
  await expect(
    persistent.router.chat("review", input, signal, quiet),
  ).rejects.toBeInstanceOf(MemoryPressureError);
  expect(persistent.payloads).toHaveLength(2);
});
it("samples memory at dispatch, records task timing and stops after an incomplete stage", async () => {
  const samples = [ample, tight, tight];
  const routes: Route[] = [];
  const provider = {
    inspect: async () => state,
    infill: async () => "",
    chat: async () => ({ truncated: false }),
  };
  const router = new LocalRouter(
    provider,
    () => ({}),
    () => samples.shift()!,
  );
  await Promise.all(
    [1, 2, 3].map(() =>
      router.chat("edit", input, signal, quiet, undefined, (r) =>
        routes.push(r),
      ),
    ),
  );
  expect(routes.map((r) => r.model.name)).toEqual([
    large.name,
    small.name,
    small.name,
  ]);
  expect(routes[2]!.latencyMs).toBeGreaterThan(0);
  const incomplete = fixture([
    new Response(
      '{"message":{"role":"assistant","content":"draft"},"done":true,"done_reason":"length"}',
    ),
  ]);
  await expect(
    incomplete.router.sequence("fixture", signal, quiet),
  ).rejects.toThrow(/Incomplete/);
  expect(incomplete.payloads).toHaveLength(1);
});
it("keeps sequential stages in order and checks prior output before forwarding", async () => {
  const { router, payloads } = fixture([ok(), ok(), ok()]);
  const stages = await router.sequence("fixture", signal, quiet);
  expect(stages.map((s) => s.task)).toEqual(["plan", "edit", "review"]);
  expect(payloads).toHaveLength(3);
  const denied = fixture([ok()]);
  await expect(
    denied.router.sequence("fixture", signal, (text) => {
      if (text === "ok") throw Error("blocked");
    }),
  ).rejects.toThrow("blocked");
  expect(denied.payloads).toHaveLength(1);
});
