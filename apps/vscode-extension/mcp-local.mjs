// Standalone, offline example. No file, network, model or shell access is needed.
import { createInterface } from "node:readline";
if (
  !process.permission ||
  ["net", "fs.write", "child"].some((p) => process.permission.has(p))
)
  throw Error("Restricted Node required");
const protocolVersion = "2025-11-25";
const uri = "fixture://local/guide";
const name = "Kernivio local example";
const text = (value) => ({ type: "text", text: value });
const valid = (value) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 200;
let state = 0;
function respond({ method, params }) {
  if (
    state === 0 &&
    method === "initialize" &&
    params.protocolVersion === protocolVersion
  ) {
    state = 1;
    return {
      protocolVersion,
      serverInfo: { name, version: "1.0.0" },
      capabilities: { tools: {}, resources: {}, prompts: {} },
    };
  }
  if (state === 1 && method === "notifications/initialized") {
    state = 2;
    return;
  }
  if (state !== 2) throw Error("Unexpected request");
  switch (method) {
    case "tools/list":
      return {
        tools: [
          {
            name: "wordCount",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", minLength: 1, maxLength: 200 },
              },
              required: ["text"],
              additionalProperties: false,
            },
          },
        ],
      };
    case "resources/list":
      return { resources: [{ name: "Offline guide", uri }] };
    case "prompts/list":
      return {
        prompts: [
          { name: "explain", arguments: [{ name: "topic", required: true }] },
        ],
      };
    case "tools/call":
      if (params.name === "wordCount" && valid(params.arguments.text))
        return {
          content: [
            text(
              "Words counted: " +
                params.arguments.text.trim().split(/\s+/u).length,
            ),
          ],
        };
      break;
    case "resources/read":
      if (params.uri === uri)
        return {
          contents: [
            {
              uri,
              mimeType: "text/plain",
              text: "This local example counts words and prepares an explanation prompt. Nothing is sent to a model.",
            },
          ],
        };
      break;
    case "prompts/get":
      if (params.name === "explain" && valid(params.arguments.topic))
        return {
          messages: [
            {
              role: "user",
              content: text(
                "Explain " + params.arguments.topic + " with a small example.",
              ),
            },
          ],
        };
  }
  throw Error("Unsupported request");
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  try {
    const result = respond(request);
    if (result)
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n",
      );
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "Invalid request" },
      }) + "\n",
    );
  }
}
