import { createInterface } from "node:readline";
import assert from "node:assert/strict";

assert.equal(process.permission.has("net"), false);
assert.equal(process.permission.has("child"), false);
assert.equal(process.permission.has("fs.write"), false);
assert.equal(process.env.KERNIVIO_PARENT_ONLY, undefined);
const protocolVersion = "2025-11-25";
const sequence = [
  [
    "initialize",
    {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "kernivio", version: "0.0.1" },
    },
    {
      serverInfo: { name: "local-fixture", version: "1" },
      protocolVersion,
      capabilities: { tools: {}, resources: {}, prompts: {} },
    },
  ],
  ["notifications/initialized"],
  [
    "tools/list",
    {},
    {
      tools: [
        {
          name: "echo",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
          },
        },
      ],
    },
  ],
  [
    "resources/list",
    {},
    {
      resources: [{ name: "First", uri: "fixture://local/first" }],
      nextCursor: "next",
    },
  ],
  [
    "resources/list",
    { cursor: "next" },
    { resources: [{ name: "Second", uri: "fixture://local/second" }] },
  ],
  [
    "prompts/list",
    {},
    {
      prompts: [
        { name: "describe", arguments: [{ name: "topic", required: true }] },
      ],
    },
  ],
];
let id = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const [method, params, result] = sequence.shift();
  const expected = { jsonrpc: "2.0", method };
  if (result) Object.assign(expected, { id: ++id, params });
  assert.deepEqual(JSON.parse(line), expected);
  if (result)
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
assert.equal(sequence.length, 0);
