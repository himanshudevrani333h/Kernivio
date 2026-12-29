import { createHash } from "node:crypto";
import { createInventory } from "@kernivio/codebase-indexer";
import { sensitive } from "@kernivio/autocomplete-engine";
import {
  createDispatcher,
  type HostScope,
  type Observation,
  type Command,
} from "./index.js";
import { filesFor, type Change } from "./files.js";
import {
  bounded,
  execute,
  gitView,
  resolveCommand,
  commandInput,
  type Invocation,
  type Result,
} from "./process.js";
export type { Result, Change, Invocation };
export async function reviewChanges(
  root: string,
  git: string,
  scope: "working" | "staged" | { base: string },
  signal: AbortSignal,
) {
  const files = await filesFor([root], () => true);
  const inventory = await createInventory(files.roots);
  const eligible = (await inventory.refresh(0, signal)).changed;
  return gitView(
    files.roots[0]!,
    git,
    eligible,
    (path) => files.read(0, path),
    (path) => files.deleted(0, path),
    true,
    undefined,
    signal,
    scope,
  );
}
export type Review = Change | Invocation;
export interface Ports {
  paths: readonly string[];
  scope: () => HostScope;
  clean: (absolute: string) => boolean;
  approve: (review: Review, signal: AbortSignal) => Promise<boolean>;
  node: string;
  git: string;
  diagnostics: (absolute: string, signal: AbortSignal) => Promise<string>;
  lookup: (
    call: Extract<Observation, { tool: "search" | "symbols" }>,
    signal: AbortSignal,
  ) => Promise<string>;
}
export interface Outcome extends Result {
  tool: string;
  status:
    "observed" | "changed" | "executed" | "denied" | "failed" | "conflict";
}

export async function createTools(host: Ports) {
  const files = await filesFor(host.paths, host.clean);
  const initial = host.scope();
  const history: { root: number; change: Change }[] = [];
  let running = false;
  function check(root: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const scope = host.scope();
    if (
      !scope.local ||
      !scope.trusted ||
      scope.session !== initial.session ||
      scope.mode !== initial.mode ||
      !scope.roots.includes(root) ||
      !files.roots[root]
    )
      throw Error("Scope expired");
  }
  async function list(root: number, signal: AbortSignal) {
    const inventory = await createInventory(files.roots);
    return (await inventory.refresh(root, signal)).changed;
  }
  async function observe(
    call: Observation,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const { tool, root } = call;
    check(root, signal);
    let text: string;
    if (call.tool === "read" || call.tool === "diagnostics") {
      const name = await files.target(root, call.path);
      const source = await files.read(root, call.path);
      if (source === undefined) throw Error("Excluded");
      text =
        call.tool === "read" ? source : await host.diagnostics(name, signal);
      if (!host.clean(name) || (await files.read(root, call.path)) !== source)
        throw Error("Stale");
    } else if (call.tool === "list") {
      const prefix = call.path ? call.path + "/" : "";
      text = (await list(root, signal))
        .filter((n) => n.startsWith(prefix))
        .slice(0, 80)
        .join("\n");
    } else if (call.tool === "search" || call.tool === "symbols") {
      if (sensitive.test(call.query)) throw Error("Sensitive");
      text = await host.lookup(call, signal);
    } else {
      text = await gitView(
        files.roots[root]!,
        host.git,
        await list(root, signal),
        (path) => files.read(root, path),
        (path) => files.deleted(root, path),
        call.tool === "gitDiff",
        call.tool === "gitDiff" ? call.path : undefined,
        signal,
      );
    }
    check(root, signal);
    return { tool, status: "observed", text: bounded(text) };
  }
  async function invocation(call: Command, signal: AbortSignal) {
    const root = call.root;
    const version =
      call.tool === "terminal" &&
      call.args.length === 1 &&
      call.args[0] === "--version";
    const names = version ? [] : await list(root, signal);
    const command = await resolveCommand(
      call,
      files.roots[root]!,
      host.node,
      names,
    );
    const hash = createHash("sha256");
    for (const name of names) {
      if (!commandInput(call, name)) continue;
      check(root, signal);
      const path = await files.target(root, name);
      const text = await files.read(root, name);
      if (text === undefined || !host.clean(path)) throw Error("Stale");
      hash.update(JSON.stringify([name, text]));
    }
    return { command, digest: hash.digest("hex") };
  }
  async function confirm(review: Review, root: number, signal: AbortSignal) {
    check(root, signal);
    const approved = await host.approve(structuredClone(review), signal);
    check(root, signal);
    return approved === true;
  }
  const dispatch = createDispatcher<Outcome>(
    host.scope,
    observe,
    async (call, signal, guard) => {
      const { root, tool } = call;
      check(root, signal);
      const denied: Outcome = {
        tool,
        status: "denied",
        text: "Review declined",
      };
      if (call.tool === "terminal" || call.tool === "test") {
        const prepared = await invocation(call, signal);
        if (!(await confirm(prepared.command, root, signal))) return denied;
        const current = await invocation(call, signal);
        if (JSON.stringify(current) !== JSON.stringify(prepared))
          return { tool, status: "conflict", text: "Command inputs changed" };
        guard();
        return {
          tool,
          status: "executed",
          ...(await execute(current.command, signal)),
        };
      }
      if (history.length >= 12) throw Error("Checkpoint limit");
      const change = await files.prepare(call);
      if (!(await confirm(change, root, signal))) return denied;
      try {
        await files.commit(root, change, guard);
      } catch {
        signal.throwIfAborted();
        return {
          tool,
          status: "conflict",
          text: "Write conflict or unavailable target. Inspect workspace.",
        };
      }
      history.push({ root, change });
      return { tool, status: "changed", text: "Applied to saved file" };
    },
  );
  async function invoke(raw: string, signal: AbortSignal): Promise<Outcome> {
    if (running) throw Error("Busy");
    running = true;
    try {
      const result = await dispatch(raw, signal);
      if (result.status === "observed") return result.value;
      return {
        tool: "request",
        status: result.status === "failed" ? "failed" : "denied",
        text:
          result.status === "denied"
            ? result.reason
            : "Unavailable or unsafe operation",
      };
    } finally {
      running = false;
    }
  }
  function checkpoints() {
    return history.map(({ change }, index) => ({
      index,
      operation: change.operation,
      paths: change.entries.map((e) => e.path),
    }));
  }
  async function rollback(index: number, signal: AbortSignal) {
    const item = history[index];
    if (!Number.isInteger(index) || !item || running)
      throw Error("Unavailable checkpoint");
    running = true;
    try {
      const { root, change } = item;
      check(root, signal);
      if (
        history
          .slice(index + 1)
          .some(
            (other) =>
              other.root === root &&
              other.change.entries.some((a) =>
                change.entries.some((b) => a.path === b.path),
              ),
          )
      )
        return "conflict";
      const inverse: Change = {
        kind: "change",
        operation: "rollback",
        cwd: change.cwd,
        entries: change.entries.map(({ path, before, after }) => ({
          path,
          before: after,
          after: before,
        })),
      };
      if (!(await confirm(inverse, root, signal))) return "denied";
      try {
        await files.commit(root, inverse, () => check(root, signal));
      } catch {
        signal.throwIfAborted();
        return "conflict";
      }
      history.splice(index, 1);
      return "restored";
    } finally {
      running = false;
    }
  }
  return { invoke, checkpoints, rollback };
}
