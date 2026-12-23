import { Agent, ClientRequest, type IncomingMessage } from "node:http";
import { Agent as SecureAgent } from "node:https";
import { X509Certificate, randomBytes } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import type { Socket } from "node:net";
import { z } from "zod";
import { InferenceError } from "./registry.js";

export interface LocalEndpoint {
  port: number;
  model: string;
  token: string;
  certificate: string;
}

const answer = z.object({
  choices: z.tuple([
    z.object({
      message: z.object({
        role: z.literal("assistant"),
        content: z.string().max(8192),
      }),
      finish_reason: z.enum(["stop", "length"]),
    }),
  ]),
});
const models = z.object({
  data: z.array(z.object({ id: z.string() })).max(32),
});

async function read(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 65536)
      throw new InferenceError("Local response exceeded the limit.");
    chunks.push(chunk);
  }
  if (!response.complete)
    throw new InferenceError("Incomplete local response.");
  return Buffer.concat(chunks);
}

// Only the supervised child can use plain HTTP. Its alias is a per-launch
// challenge. Require the same TCP connection from identity check to inference.
export async function exchange(
  endpoint:
    LocalEndpoint | { port: number; model: string; token: string; child: true },
  prompt: string,
  signal: AbortSignal,
  guard: () => void = () => {},
) {
  const { port, token, model } = endpoint;
  const child =
    "child" in endpoint &&
    Object.hasOwn(endpoint, "child") &&
    endpoint.child === true;
  const host = "127.0.0.1";
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !/^[A-Za-z0-9._~-]{24,256}$/.test(token) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(model)
  )
    throw new InferenceError("Invalid local service port, model or token.");
  let cert: X509Certificate | undefined;
  if ("certificate" in endpoint && !child) {
    if (
      !/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(
        endpoint.certificate,
      ) ||
      endpoint.certificate.length > 16384
    )
      throw new InferenceError("Choose one public PEM certificate.");
    cert = new X509Certificate(endpoint.certificate);
    if (!cert.checkIP(host))
      throw new InferenceError("Expected a loopback certificate.");
  } else if (!child) {
    throw new InferenceError("A pinned certificate is required.");
  }
  // Own the agent and construct requests directly. Extension hosts may wrap
  // http.request for proxy selection, replacing the verified connection.
  const agent = cert
    ? new SecureAgent({
        keepAlive: true,
        maxSockets: 1,
        maxCachedSessions: 0,
        ca: cert.toString(),
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
        checkServerIdentity: (name, peer) =>
          peer.raw.equals(cert!.raw)
            ? checkServerIdentity(name, peer)
            : Error("Certificate changed"),
      })
    : new Agent({ keepAlive: true, maxSockets: 1 });
  let verified: Socket | undefined;
  async function call(path: string, key: string, payload?: object) {
    signal.throwIfAborted();
    const body = payload ? JSON.stringify(payload) : undefined;
    const options = {
      hostname: host,
      port,
      path,
      method: body ? "POST" : "GET",
      signal,
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
        "content-length": body ? Buffer.byteLength(body) : 0,
      },
      maxHeaderSize: 8192,
    };
    return new Promise<{
      status: number | undefined;
      body: Buffer;
      socket: Socket;
    }>((resolve, reject) => {
      const receive = (response: IncomingMessage) => {
        const socket = response.socket;
        void read(response).then(
          (data) =>
            resolve({ status: response.statusCode, body: data, socket }),
          reject,
        );
      };
      const req = new ClientRequest(
        { ...options, agent, protocol: cert ? "https:" : "http:" },
        receive,
      );
      req.on("error", reject);
      req.once("socket", (socket) => {
        if (verified && socket !== verified) {
          req.destroy(
            new InferenceError(
              "The verified connection changed. Retry explicitly.",
            ),
          );
          return;
        }
        try {
          guard();
          signal.throwIfAborted();
          req.end(body);
        } catch {
          req.destroy(
            new InferenceError("Local request cancelled or scope changed."),
          );
        }
      });
    });
  }
  try {
    const path = "/v1/chat/completions";
    const denied = await call(path, randomBytes(32).toString("hex"), {});
    if (denied.status !== 401 && denied.status !== 403)
      throw new InferenceError(
        "The local endpoint must reject invalid credentials.",
      );
    const identity = await call("/v1/models", token);
    if (identity.status !== 200)
      throw new InferenceError(
        "Local credentials refused or no model catalog available.",
      );
    const catalog = models.parse(JSON.parse(identity.body.toString())).data;
    if (!catalog.some((item) => item.id === model))
      throw new InferenceError("Native model identity check failed.");
    if (child) {
      if (!identity.socket || identity.socket.destroyed)
        throw new InferenceError("The verified connection closed.");
      verified = identity.socket;
    }
    const reply = await call(path, token, {
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: 128,
      stream: false,
    });
    if (reply.status !== 200)
      throw new InferenceError(
        "Local chat refused. Check the service and credentials.",
      );
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      reply.body,
    );
    const [choice] = answer.parse(JSON.parse(decoded)).choices;
    if (!choice.message.content.trim())
      throw new InferenceError("Empty local reply.");
    return {
      text: choice.message.content,
      truncated: choice.finish_reason === "length",
    };
  } finally {
    agent.destroy();
  }
}
