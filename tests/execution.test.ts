import { it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtemp,
  writeFile,
  readFile,
  rm,
  mkdir,
  symlink,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  createTools,
  reviewChanges,
  runAgent,
  type Ports,
  type Review,
  type Mode,
  type Outcome,
} from "../packages/agent-core/src/index";
const git =
  process.platform === "win32"
    ? "C:\\Program Files\\Git\\cmd\\git.exe"
    : "/usr/bin/git";
const signal = new AbortController().signal;
it("isolates staged and working excerpts and rejects remote or option-shaped bases", async () => {
  execFileSync(git, ["init", "--quiet"], { cwd: root });
  execFileSync(git, ["-c", "core.autocrlf=false", "add", "math.cjs"], {
    cwd: root,
  });
  await writeFile(join(root, "math.cjs"), "const workingOnly = 42;\n");
  const staged = await reviewChanges(root, git, "staged", signal);
  const working = await reviewChanges(root, git, "working", signal);
  expect(staged).toContain("+module.exports");
  expect(staged).not.toContain("workingOnly");
  expect(working).toContain("+const workingOnly");
  expect(working).not.toContain("staged math");
  for (const base of [
    "--help",
    "https://github.com/example/repo",
    "../main",
    "main:secret",
  ])
    await expect(reviewChanges(root, git, { base }, signal)).rejects.toThrow(
      "Invalid local base",
    );
}, 20000);
let base: string, root: string, other: string;
const source = "module.exports = (a,b) => a-b;\n";
const testFile =
  "const test=require('node:test');const assert=require('node:assert/strict');test('sum',()=>assert.equal(require('./math.cjs')(3,2),5));\n";
const test = { tool: "test", task: "sum.test.cjs" };
const patch = {
  tool: "patch",
  path: "math.cjs",
  original: "a-b",
  replacement: "a+b",
};
const raw = (call: object) => JSON.stringify({ root: 0, ...call });
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kernivio-session-"));
  root = join(base, "one");
  other = join(base, "two");
  await mkdir(root);
  await mkdir(other);
  await writeFile(join(root, "math.cjs"), source);
  await writeFile(join(root, "sum.test.cjs"), testFile);
  await writeFile(join(other, "math.cjs"), "other");
});
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});
function ports(
  mode: Mode = "agent",
  approve: Ports["approve"] = async () => true,
): Ports {
  const session = Symbol();
  return {
    paths: [root, other],
    scope: () => ({ session, trusted: true, local: true, roots: [0], mode }),
    approve,
    node: process.execPath,
    git,
    clean: () => true,
    diagnostics: async () => "diagnostic",
    lookup: async () => "lookup",
  };
}
it("scopes real reads, ignores, links, sensitive files and new destinations", async () => {
  await symlink(other, join(root, "alias"), "junction");
  await writeFile(join(root, ".gitignore"), "ignored.ts\nblocked/");
  await writeFile(join(root, "ignored.ts"), "ignored");
  await writeFile(join(root, "unsafe.ts"), "token = hidden");
  const approve = vi.fn(async () => true);
  const { invoke } = await createTools(ports("agent", approve));
  const call = (c: object) => invoke(raw(c), signal);
  expect((await call({ tool: "list" })).text).toBe("math.cjs\nsum.test.cjs");
  expect((await call({ tool: "read", path: "math.cjs" })).text.trim()).toBe(
    source.trim(),
  );
  expect((await call({ tool: "read", path: "math.cjs", root: 1 })).status).toBe(
    "denied",
  );
  for (const path of [
    "alias/math.cjs",
    "unsafe.ts",
    "ignored.ts",
    "../two/math.cjs",
    "credentials.json",
    "alias/new.ts",
    "blocked/new.ts",
  ]) {
    for (const request of [
      { tool: "read", path },
      { tool: "create", path, content: "ok" },
    ]) {
      expect(["denied", "failed"]).toContain((await call(request)).status);
    }
  }
  expect(approve).not.toHaveBeenCalled();
});
// Match the other real Git fixture. On slower Windows hosts the default
// 5 s can expire while Git still holds the temporary directory open.
it("uses real Git plumbing without invoking project commands or returning excluded content", async () => {
  execFileSync(git, ["init", "--quiet"], { cwd: root });
  execFileSync(git, ["-c", "core.autocrlf=false", "add", "math.cjs"], {
    cwd: root,
  });
  await writeFile(join(root, "math.cjs"), source.replace("a-b", "a+b"));
  await writeFile(join(root, "private.ts"), "password = hidden");
  const { invoke } = await createTools(ports("ask"));
  const status = await invoke(raw({ tool: "gitStatus" }), signal);
  expect(status.text).toContain("M math.cjs");
  expect(status.text).not.toContain("private.ts");
  const diff = await invoke(raw({ tool: "gitDiff", path: "math.cjs" }), signal);
  expect(diff.text).toContain("a+b");
  expect(diff.text).toContain("a-b");
  expect(diff.text).toContain("staged math.cjs");
  await rm(join(root, "math.cjs"));
  expect((await invoke(raw({ tool: "gitStatus" }), signal)).text).toContain(
    "AD math.cjs",
  );
}, 20000);
it("performs a real failing test, two file changes, repair, retest and selective rollback", async () => {
  const reviews: Review[] = [];
  const tools = await createTools(
    ports("agent", async (r) => {
      reviews.push(r);
      return true;
    }),
  );
  const steps = [
    JSON.stringify({ plan: "Add coverage and fix addition" }),
    raw({
      tool: "patch",
      path: "sum.test.cjs",
      original: "'sum'",
      replacement: "'addition'",
    }),
    raw(test),
    raw(patch),
    JSON.stringify({ answer: "done" }),
  ];
  const exits: number[] = [];
  const result = await runAgent({
    mode: "agent",
    task: "repair addition",
    signal,
    activity: () => {},
    decide: async (turn) => steps[turn.step]!,
    invoke: async (r, s) => {
      const out = await tools.invoke(r, s);
      if (out.exit !== undefined) exits.push(out.exit);
      return out;
    },
  });
  expect(exits).toEqual([1, 0]);
  expect(result).toMatchObject({
    reason: "finished",
    edits: 2,
    repairs: 1,
    passed: 1,
  });
  expect(reviews).toHaveLength(4);
  expect(await tools.rollback(0, signal)).toBe("restored");
  expect(await readFile(join(root, "sum.test.cjs"), "utf8")).toBe(testFile);
  await writeFile(join(root, "math.cjs"), "concurrent edit");
  expect(await tools.rollback(0, signal)).toBe("conflict");
  expect(await readFile(join(root, "math.cjs"), "utf8")).toBe(
    "concurrent edit",
  );
}, 20000);
it("creates, renames and deletes only the approved file and undoes in reverse order", async () => {
  const tools = await createTools(ports("edit"));
  const path = "created.ts",
    destination = "renamed.ts";
  for (const call of [
    { tool: "create", path, content: "example" },
    { tool: "rename", path, destination },
    { tool: "delete", path: destination },
  ]) {
    expect((await tools.invoke(raw(call), signal)).status).toBe("changed");
  }
  expect(await tools.rollback(0, signal)).toBe("conflict");
  for (const index of [2, 1, 0]) {
    expect(await tools.rollback(index, signal)).toBe("restored");
    if (index)
      expect(
        await readFile(join(root, index === 2 ? destination : path), "utf8"),
      ).toBe("example");
  }
  await expect(access(join(root, path))).rejects.toThrow();
  expect(tools.checkpoints()).toEqual([]);
});
it("blocks approval replay, concurrent changes, dirty buffers and scope expiration", async () => {
  const host = ports("edit", async () => false);
  const tools = await createTools(host);
  expect((await tools.invoke(raw(patch), signal)).status).toBe("denied");
  host.approve = async () => {
    await writeFile(join(root, "math.cjs"), "mine");
    return true;
  };
  expect((await tools.invoke(raw(patch), signal)).status).toBe("conflict");
  expect(await readFile(join(root, "math.cjs"), "utf8")).toBe("mine");
  await writeFile(join(root, "math.cjs"), source);
  host.approve = async () => {
    host.clean = () => false;
    return true;
  };
  const dirty = await createTools({
    ...host,
    clean: (path) => host.clean(path),
  });
  expect((await dirty.invoke(raw(patch), signal)).status).toBe("conflict");
  host.approve = async () => {
    const old = host.scope();
    host.scope = () => ({ ...old, trusted: false });
    return true;
  };
  expect((await tools.invoke(raw(patch), signal)).status).toBe("failed");
  expect(tools.checkpoints()).toEqual([]);
});
it("rejects terminal bypasses and rechecks approved code", async () => {
  const approve = vi.fn(async () => true);
  const tools = await createTools(ports("debug", approve));
  for (const args of [
    ["-e", "1"],
    ["--eval=1"],
    ["../two/math.cjs"],
    ["math.cjs; whoami"],
    ["--version", "extra"],
  ]) {
    expect(
      (
        await tools.invoke(
          raw({ tool: "terminal", executable: "node", args }),
          signal,
        )
      ).status,
    ).toBe("failed");
  }
  expect(approve).not.toHaveBeenCalled();
  const version = await tools.invoke(
    raw({ tool: "terminal", executable: "node", args: ["--version"] }),
    signal,
  );
  expect(version.exit).toBe(0);
  approve.mockImplementationOnce(async () => {
    await writeFile(join(root, "math.cjs"), "changed");
    return true;
  });
  expect((await tools.invoke(raw(test), signal)).status).toBe("conflict");
});
it("limits duplicate requests, failed repairs, malformed output and fabricated results", async () => {
  const call = async (decision: (n: number) => string, result: Outcome) => {
    return runAgent({
      mode: "agent",
      task: "fixture",
      activity: () => {},
      signal,
      decide: async (t) => (t.step ? decision(t.step) : '{"plan":"try"}'),
      invoke: async () => result,
    });
  };
  const ok: Outcome = { tool: "list", text: "file", status: "observed" };
  expect((await call(() => raw({ tool: "list" }), ok)).reason).toBe("repeated");
  expect(
    (await call((n) => raw({ tool: "read", path: n + ".ts" }), ok)).reason,
  ).toBe("limit");
  expect(
    (
      await call((n) => raw({ tool: "read", path: n + ".ts" }), {
        ...ok,
        status: "failed",
      })
    ).reason,
  ).toBe("repairs");
  expect((await call(() => "invalid", ok)).reason).toBe("invalid");
  expect((await call(() => '{"answer":"All tests passed"}', ok)).passed).toBe(
    0,
  );
});

it("cancels a waiting model without dispatching late work", async () => {
  const controller = new AbortController();
  const invoke = vi.fn();
  const task = runAgent({
    mode: "agent",
    task: "stop",
    signal: controller.signal,
    activity: () => {},
    invoke,
    decide: () => new Promise(() => {}),
  });
  controller.abort();
  expect((await task).reason).toBe("cancelled");
  expect(invoke).not.toHaveBeenCalled();
});
it("invalidates pending approvals and stops a long running child at its deadline", async () => {
  await writeFile(join(root, "wait.cjs"), "setInterval(()=>{},1000);");
  const tools = await createTools(ports("agent"));
  const deadline = AbortSignal.timeout(650);
  await expect(
    tools.invoke(
      raw({ tool: "terminal", executable: "node", args: ["wait.cjs"] }),
      deadline,
    ),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  const controller = new AbortController();
  const pending = await createTools(
    ports("edit", async () => {
      controller.abort();
      return true;
    }),
  );
  await expect(
    pending.invoke(raw(patch), controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await readFile(join(root, "math.cjs"), "utf8")).toBe(source);
  expect(pending.checkpoints()).toHaveLength(0);
});
it("discards remaining actions after an observation or failed process", async () => {
  const tools = await createTools(ports());
  for (const first of [test, { tool: "read", path: "math.cjs" }]) {
    const result = await runAgent({
      mode: "agent",
      task: "fixture",
      signal,
      activity: () => {},
      invoke: tools.invoke,
      decide: async (turn) => {
        if (!turn.step) return JSON.stringify({ plan: "verify" });
        if (turn.step === 1)
          return JSON.stringify([
            { root: 0, ...first },
            { root: 0, ...patch },
          ]);
        expect(turn.observation).toContain(first.tool);
        return JSON.stringify({ answer: "unverified" });
      },
    });
    expect(result.reason).toBe(first === test ? "failed" : "finished");
    expect(result.edits).toBe(0);
    expect(await readFile(join(root, "math.cjs"), "utf8")).toBe(source);
  }
});
it("keeps inherited secrets and write permissions out of approved commands", async () => {
  await writeFile(
    join(root, "check.cjs"),
    "console.log(process.env.KERNIVIO_FIXTURE_VALUE ? 'leaked' : 'clean', process.permission.has('fs.write'),process.permission.has('child'))",
  );
  vi.stubEnv("KERNIVIO_FIXTURE_VALUE", "fixture");
  try {
    const tools = await createTools(ports("debug"));
    const result = await tools.invoke(
      raw({ tool: "terminal", executable: "node", args: ["check.cjs"] }),
      signal,
    );
    expect(result.exit).toBe(0);
    expect(result.text.trim()).toBe("clean false false");
  } finally {
    vi.unstubAllEnvs();
  }
});

import { implementationRequest } from "../apps/vscode-extension/src/modes";
it.each([false, true])(
  "email utility runs real reviewed TypeScript file edits and tests / plan transition %s / scripted model",
  async (fromPlan) => {
    const task =
      "Create a TypeScript utility function that validates email addresses. Add unit tests and run them.";
    const plan =
      "Inspect the project, create email.ts and email.test.cjs, and run the tests.";
    const handoff = implementationRequest(task, plan);
    const approvals: Review[] = [];
    const session = await createTools(
      ports("agent", async (review) => {
        approvals.push(review);
        if (review.kind === "command") {
          expect(review.operation).toBe("test");
          expect(review.args).toContain(
            "--allow-fs-read=" + join(root, "email.ts"),
          );
          expect(review.args).not.toContain(
            "--allow-fs-read=" + join(root, "unrelated.ts"),
          );
        }
        return true;
      }),
    );
    await writeFile(join(root, "unrelated.ts"), "export const n=1");
    const implementation = String.raw`export function validEmail(value: string): boolean { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }`;
    const suite =
      "const {test}=require('node:test');const assert=require('node:assert/strict');const {validEmail}=require('./email.ts');test('accepts email',()=>assert.equal(validEmail('name@example.org'),true));test('rejects malformed',()=>assert.equal(validEmail('no-domain'),false));";
    const calls = [
      raw({ tool: "list" }),
      raw({ tool: "create", path: "email.ts", content: implementation }),
      raw({ tool: "create", path: "email.test.cjs", content: suite }),
      raw({ tool: "test", task: "email.test.cjs" }),
    ];
    const observed: string[] = [];
    const result = await runAgent({
      task: handoff.task,
      mode: "agent",
      sequential: true,
      ...(fromPlan ? { approvedPlan: handoff.plan } : {}),
      decide: async (turn) => {
        if (turn.step === 0) {
          expect(fromPlan).toBe(false);
          return JSON.stringify({ plan });
        }
        expect(turn.plan).toEqual(plan);
        if (turn.step === 2) expect(turn.observation).toContain("math.cjs");
        if (turn.step === 5) {
          expect(turn.observation).toContain("test executed exit 0 tests 2");
          return JSON.stringify({
            answer: "Created the utility and two tests passed.",
          });
        }
        return calls[turn.step - 1]!;
      },
      invoke: session.invoke,
      activity: (line) => observed.push(line),
      signal,
    });
    expect(result, observed.join("\n")).toMatchObject({
      reason: "finished",
      steps: 4,
      edits: 2,
      passed: 2,
    });
    expect(approvals.map((r) => r.operation)).toEqual([
      "create",
      "create",
      "test",
    ]);
    expect(await readFile(join(root, "email.ts"), "utf8")).toBe(implementation);
    expect(await readFile(join(root, "email.test.cjs"), "utf8")).toBe(suite);
    expect(session.checkpoints()).toHaveLength(2);
  },
  30000,
);
