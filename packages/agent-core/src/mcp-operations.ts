import { z } from "zod";
import { sensitive } from "@kernivio/autocomplete-engine";
import type { McpCatalog, McpHost } from "./mcp.js";

const key = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/)
  .refine((k) => !["__proto__", "constructor", "prototype"].includes(k));
const text = z
  .string()
  .max(1024)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u);
const field = z.strictObject({
  type: z.enum(["string", "integer", "number", "boolean"]),
  description: text.optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
});
const schema = z.strictObject({
  type: z.literal("object"),
  properties: z.record(key, field).default({}),
  required: z.array(key).max(16).default([]),
  additionalProperties: z.literal(false).optional(),
});
const args = z.record(key, z.union([text, z.number().finite(), z.boolean()]));
const operation = z.discriminatedUnion("method", [
  z.strictObject({
    method: z.literal("tools/call"),
    params: z.strictObject({ name: key, arguments: args }),
  }),
  z.strictObject({
    method: z.literal("prompts/get"),
    params: z.strictObject({ name: key, arguments: z.record(key, text) }),
  }),
  z.strictObject({
    method: z.literal("resources/read"),
    params: z.strictObject({ uri: text }),
  }),
]);
export type McpOperation = z.infer<typeof operation>;
export interface McpSessionHost extends McpHost {
  select: (
    catalog: McpCatalog,
    signal: AbortSignal,
  ) => Promise<McpOperation | undefined>;
  approveOperation: (
    request: McpOperation,
    signal: AbortSignal,
  ) => Promise<boolean>;
}
export interface McpResult {
  method: McpOperation["method"];
  untrustedText: string;
}
export function validateOperation(
  catalog: McpCatalog,
  input: unknown,
): McpOperation {
  const call = operation.parse(input);
  const wire = JSON.stringify(call);
  if (Buffer.byteLength(wire) > 4096 || sensitive.test(wire)) throw Error();
  if (call.method === "resources/read") {
    const uri = call.params.uri;
    if (
      !/^(?:fixture|mcp):\/\/local\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(
        uri,
      ) ||
      !catalog.resources.some((r) => r.uri === uri)
    )
      throw Error();
    return call;
  }
  const { name, arguments: values } = call.params;
  if (Object.keys(values).length > 16) throw Error();
  if (call.method === "prompts/get") {
    const prompt = catalog.prompts.find((p) => p.name === name);
    if (!prompt) throw Error();
    const fields = prompt.arguments ?? [];
    if (
      new Set(fields.map((f) => f.name)).size !== fields.length ||
      fields.some((f) => f.required && !Object.hasOwn(values, f.name)) ||
      Object.keys(values).some((k) => !fields.some((f) => f.name === k))
    )
      throw Error();
  } else {
    const target = catalog.tools.find((t) => t.name === name);
    if (!target || Object.hasOwn(target, "outputSchema")) throw Error();
    const spec = schema.parse(target.inputSchema);
    if (
      Object.keys(spec.properties).length > 16 ||
      spec.required.some((k) => !Object.hasOwn(values, k))
    )
      throw Error();
    for (const [k, v] of Object.entries(values)) {
      if (!Object.hasOwn(spec.properties, k)) throw Error();
      const f = spec.properties[k]!;
      if (f.type === "integer" ? !Number.isSafeInteger(v) : typeof v !== f.type)
        throw Error();
      if (
        typeof v === "string" &&
        ([...v].length < (f.minLength ?? 0) ||
          [...v].length > (f.maxLength ?? 1024))
      )
        throw Error();
    }
  }
  return call;
}
const body = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !/[\p{Cf}\p{Cs}\p{Cc}]/u.test(s.replace(/[\n\t]/g, "")));
const content = z.strictObject({ type: z.literal("text"), text: body });
export function parseResult(call: McpOperation, raw: unknown): McpResult {
  let result: string;
  if (call.method === "tools/call") {
    result = z
      .strictObject({
        isError: z.literal(false).optional(),
        content: z.array(content).min(1).max(8),
      })
      .parse(raw)
      .content.map((c) => c.text)
      .join("\n");
  } else if (call.method === "resources/read") {
    result = z
      .strictObject({
        contents: z.tuple([
          z.strictObject({
            uri: z.literal(call.params.uri),
            text: body,
            mimeType: z.literal("text/plain").optional(),
          }),
        ]),
      })
      .parse(raw).contents[0].text;
  } else {
    result = z
      .strictObject({
        description: text.optional(),
        messages: z
          .array(
            z.strictObject({ role: z.enum(["user", "assistant"]), content }),
          )
          .min(1)
          .max(8),
      })
      .parse(raw)
      .messages.map((m) => m.role + " · " + m.content.text)
      .join("\n");
  }
  if (sensitive.test(result) || Buffer.byteLength(result) > 8192) throw Error();
  return { method: call.method, untrustedText: result };
}
