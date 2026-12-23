import { it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  runMcp,
  runExtensionAgent,
  type HostScope,
  type McpCatalog,
  type McpOperation,
  type McpSessionHost,
  type ExtensionHost,
} from "../packages/agent-core/src/index";
import {
  validateOperation,
  parseResult,
} from "../packages/agent-core/src/mcp-operations";

const catalog: McpCatalog = {
  server: { name: "example", version: "1" },
  tools: [
    {
      name: "count",
      inputSchema: {
        type: "object",
        properties: {
          n: { type: "integer" },
          text: { type: "string", maxLength: 4 },
        },
        required: ["n"],
        additionalProperties: false,
      },
    },
  ],
  prompts: [
    { name: "explain", arguments: [{ name: "topic", required: true }] },
  ],
  resources: [
    { name: "guide", uri: "fixture://local/guide" },
    { name: "external", uri: "https://example.invalid" },
  ],
};
const tool = (values: Record<string, string | number>): McpOperation => ({
  method: "tools/call",
  params: { name: "count", arguments: values },
});
const res = (uri: string): McpOperation => ({
  method: "resources/read",
  params: { uri },
});
const prompt: McpOperation = {
  method: "prompts/get",
  params: { name: "explain", arguments: { topic: "local" } },
};
it("only accepts catalog entries, known argument keys and supported constraints", () => {
  for (const call of [tool({ n: 2 }), res("fixture://local/guide"), prompt])
    expect(validateOperation(catalog, call)).toEqual(call);
  for (const call of [
    tool({}),
    tool({ n: "1" }),
    tool({ n: 1.1 }),
    tool({ n: 1, text: "oversize" }),
    tool({ n: 1, extra: "x" }),
    tool({ n: 1, constructor: "x" }),
    res("fixture://local/unknown"),
    res("https://example.invalid"),
    { method: "roots/list", params: {} },
    { ...prompt, params: { name: "explain", arguments: {} } },
    {
      ...prompt,
      params: { name: "explain", arguments: { topic: "password=example" } },
    },
    { ...prompt, approve: true },
  ])
    expect(() => validateOperation(catalog, call)).toThrow();
  const unsafe = structuredClone(catalog);
  unsafe.tools[0]!.inputSchema["$ref"] = "https://example.invalid/schema";
  expect(() => validateOperation(unsafe, tool({ n: 3 }))).toThrow();
});
it("rejects failed tools, cross-resource content, credential markers and active results", () => {
  const block = { type: "text", text: "example" };
  expect(parseResult(tool({ n: 1 }), { content: [block] }).untrustedText).toBe(
    "example",
  );
  for (const response of [
    { isError: true, content: [block] },
    { content: [{ type: "image", data: "test" }] },
    { content: [{ ...block, text: "authorization: fixture" }] },
    { content: [{ ...block, text: "\u202etest" }] },
    { content: [{ ...block, text: "a".repeat(4097) }] },
    { content: [block], structuredContent: {} },
  ])
    expect(() => parseResult(tool({ n: 1 }), response)).toThrow();
  expect(() =>
    parseResult(res("fixture://local/guide"), {
      contents: [{ uri: "fixture://local/second", text: "wrong" }],
    }),
  ).toThrow();
  expect(() =>
    parseResult(prompt, { messages: [{ role: "system", content: block }] }),
  ).toThrow();
});
const live = it.skipIf(!process.allowedNodeEnvironmentFlags.has("--allow-net"));
const signal = new AbortController().signal;
function scope(): HostScope {
  return {
    trusted: true,
    local: true,
    mode: "agent",
    roots: [0],
    session: Symbol(),
  };
}
async function config(script: string) {
  const path = resolve(script);
  return {
    transport: "stdio",
    script: path,
    sha256: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  };
}
live(
  "denial sends no operation frame, even when the user supplied arguments",
  async () => {
    const state = scope();
    const host: McpSessionHost = {
      scope: () => state,
      approve: async () => true,
      select: async () => ({
        method: "tools/call",
        params: { name: "echo", arguments: { text: "fixture" } },
      }),
      approveOperation: vi.fn(async () => false),
    };
    // The fixture asserts the exact discovery transcript and exits nonzero on any extra frame.
    const fixture = await config("tests/fixtures/mcp-server.mjs");
    expect(await runMcp(fixture, host, signal)).toBeUndefined();
    expect(host.approveOperation).toHaveBeenCalledTimes(1);
  },
);
live(
  "isolates catalog and approval snapshots and rechecks scope after approval",
  async () => {
    const state = scope();
    const demo = await config("apps/vscode-extension/mcp-local.mjs");
    const host: McpSessionHost = {
      scope: () => state,
      approve: async () => true,
      select: async (catalog) => {
        catalog.tools.length = 0;
        return {
          method: "tools/call",
          params: { name: "wordCount", arguments: { text: "first second" } },
        };
      },
      approveOperation: async (request) => {
        if (request.method === "tools/call")
          request.params.arguments.text = "altered";
        return true;
      },
    };
    expect((await runMcp(demo, host, signal))?.untrustedText).toBe(
      "Words counted: 2",
    );
    await expect(
      runMcp(
        demo,
        {
          ...host,
          approveOperation: async () => {
            state.trusted = false;
            return true;
          },
        },
        signal,
      ),
    ).rejects.toThrow();
    state.trusted = true;
    await expect(
      runMcp(
        demo,
        {
          ...host,
          approveOperation: async () => {
            state.roots = [1];
            return true;
          },
        },
        signal,
      ),
    ).rejects.toThrow();
    state.roots = [0];
    const approveOperation = vi.fn(async () => true);
    await expect(
      runMcp(
        demo,
        {
          ...host,
          approveOperation,
          select: async (catalog) => {
            catalog.tools.push(...structuredClone([catalog.tools[0]!]));
            catalog.tools[1]!.name = "invented";
            return {
              method: "tools/call",
              params: { name: "invented", arguments: { text: "fixture" } },
            };
          },
        },
        signal,
      ),
    ).rejects.toThrow();
    expect(approveOperation).not.toHaveBeenCalled();
  },
  15000,
);
it("keeps SDK extensions behind the read-only dispatcher and rejects untrusted hosts", async () => {
  const current = scope();
  const observe = vi.fn(async () => "fixture");
  const host: ExtensionHost = {
    scope: () => current,
    provider: { complete: async () => "unused" },
    tools: [{ tool: "list", observe }],
    agent: {
      decide: async (turn) =>
        JSON.stringify(
          turn.step
            ? { tool: "delete", path: "guide.md", root: 0 }
            : { plan: "fixture" },
        ),
    },
  };
  const options = { task: "fixture", signal, activity: vi.fn() };
  expect((await runExtensionAgent(host, options)).reason).toBe("blocked");
  expect(observe).not.toHaveBeenCalled();
  expect(() =>
    runExtensionAgent(
      { ...host, tools: [...host.tools, ...host.tools] },
      options,
    ),
  ).toThrow();
  current.trusted = false;
  expect(() => runExtensionAgent(host, options)).toThrow();
});
