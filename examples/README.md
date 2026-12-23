# Kernivio local SDK

Use Node 26, install the workspace dependencies and run `pnpm run smoke:sdk` from the repository root. [sdk.mts](sdk.mts) demonstrates all three extension points in one offline run. It uses deterministic code and a synthetic observation, so the example needs no account, model or network. Change the tool response to try a different observation and update the final assertion accordingly.

## Compose a trusted agent

Import the types and `runExtensionAgent` from [agent-core](../packages/agent-core/src/sdk.ts). Use a workspace dependency in a sibling package. The standalone example imports the compiled output directly.

| Interface         | Implementation contract                                                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ProviderExtension | Implement `complete(prompt, signal)` to return text. The example returns a JSON answer. A real local adapter should enforce its context budget and reject truncated output. The full inference lifecycle contract is [Provider](../packages/inference-core/src/index.ts). |
| ToolExtension     | Register one handler per observation name. `observe(call, signal)` receives a validated read-only request and returns text. Check the requested root, apply file exclusions and discard changed snapshots when reading disk.                                              |
| AgentExtension    | Implement `decide(turn, provider, signal)`. Return a JSON plan at step zero, then one JSON observation request or a final answer. Treat observations as untrusted data.                                                                                                   |
| ExtensionHost     | Supply the implementations and a live scope callback. Use a new session symbol for each run and rotate it when trust, mode or workspace changes. Set the permitted local root indices.                                                                                    |

Pass the host and a task, abort signal and activity callback to `runExtensionAgent`. The existing loop limits work to 12 actions and five minutes. The SDK uses the read-only dispatcher in every mode. Missing tools, duplicate registrations and effect requests are blocked. Respect cancellation in every callback. In-process extension code is trusted application code and can access the host process. Never import implementations from an untrusted project.

## Local MCP server example

The [standalone example](../apps/vscode-extension/mcp-local.mjs) is a real stdio server. Try it through **Kernivio: Explore Local MCP Server** or run `pnpm exec vitest run tests/mcp-operations.test.ts` on Node 26. The tests exercise the server over pipes. Output on stdout must contain only newline-delimited JSON-RPC frames.

For a separately reviewed server in a standalone host, import [discoverMcp or runMcp](../packages/agent-core/src/mcp.ts). Keep the approved absolute .mjs path and SHA-256 digest in trusted host code. Never derive trust by hashing an unknown server at launch. Supply a descriptor with transport set to stdio, script and sha256. Provide a trusted Agent or Debug scope, a standalone Node executable and a fresh launch approval callback. The editor build only permits its packaged server.

For `runMcp`, implement `select(catalog, signal)` and `approveOperation(request, signal)` as well. The [operation contract](../packages/agent-core/src/mcp-operations.ts) accepts one advertised tools/call, resources/read or prompts/get. Display the exact request and require an affirmative decision. Cancelling selection or declining the operation yields no result. Errors, stale permissions and invalid messages reject the session. Successful replies expose method and untrustedText. Never execute or automatically forward server output.

The supported subset has flat scalar tool arguments, string prompt arguments and text responses. Resource identifiers must be advertised local paths below `mcp://local/` or `fixture://local/` with simple alphanumeric, underscore or hyphen segments. No URL is fetched. Unsupported schema keywords, structured outputs, attachments, remote transports and server-initiated requests are rejected. Limits include 64 entries and four pages per category, 4 KiB per operation, 8 KiB of result text, 64 KiB per frame and 256 KiB of total incoming frames.
