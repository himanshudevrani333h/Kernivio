import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { createServer as plain } from "node:http";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  nativeChat,
  nativeAvailability,
  verifyNativePackage,
  type NativeTarget,
} from "../packages/inference-core/src/index";
import { exchange } from "../packages/inference-core/src/native-transport";
import { cpuFiles } from "../packages/inference-core/src/native-manifest";

const scope = () => ({ trusted: true, remote: false });
const yes = async () => true;
const signal = new AbortController().signal;
const key = randomBytes(32).toString("hex");
const prompt = "Synthetic local task";
const mlxPrompt = "What is 2 + 2? Reply with just the digit.";
function tlsIdentity() {
  const bin =
    process.platform === "win32"
      ? join(process.env.ProgramFiles!, "Git", "usr", "bin", "openssl.exe")
      : "/usr/bin/openssl";
  // LibreSSL can treat "-" as a literal key filename. Use a private temporary
  // directory there and let the certificate default to stdout on all hosts.
  const dir =
    process.platform === "darwin"
      ? mkdtempSync(join(tmpdir(), "kernivio-tls-"))
      : undefined;
  try {
    const keyPath = dir ? join(dir, "key.pem") : "-";
    const pem = execFileSync(
      bin,
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-config",
        join(process.cwd(), "tests", "fixtures", "loopback.cnf"),
        "-keyout",
        keyPath,
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).toString();
    return {
      key: dir
        ? readFileSync(keyPath)
        : pem.match(
            /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA )?PRIVATE KEY-----/,
          )![0],
      cert: pem.match(
        /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
      )![0],
    };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
const identity = tlsIdentity();
let target: NativeTarget & { kind: "compatible" };
let behavior = "ok";
let prompts = 0;
let liveReply: string | undefined;
const server = createServer(identity, async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const valid = req.headers.authorization === "Bearer " + key;
  if (req.method === "GET" && req.url === "/v1/models") {
    if (!valid) return res.writeHead(401).end();
    return res.end(
      JSON.stringify({ data: [{ id: "local-1" }, { id: "default_model" }] }),
    );
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions")
    return res.writeHead(404).end();
  if (data.includes(prompt)) prompts++;
  if (behavior === "open") return res.writeHead(200).end();
  if (!valid) return res.writeHead(401).end();
  if (behavior === "crash") return res.destroy();
  if (behavior === "hang") return;
  if (behavior === "redirect")
    return res.writeHead(302, { location: "https://example.invalid/" }).end();
  if (behavior === "oversize") return res.end("a".repeat(70000));
  if (behavior === "invalid") return res.end('{"choices":[]}');
  const msg = JSON.parse(data);
  if (behavior === "mlx" && process.env.KERNIVIO_MLX_SMOKE === "1") {
    if (
      msg.model !== "default_model" ||
      msg.messages?.length !== 1 ||
      msg.messages[0].role !== "user" ||
      msg.messages[0].content !== mlxPrompt
    )
      return res.writeHead(400).end();
    // Feed only the synthetic request through a pipe. No unauthenticated
    // Python port, model selection, or prompt on the command line.
    const child = execFile(
      process.env.KERNIVIO_MLX_PYTHON!,
      ["-I", "tests/fixtures/mlx_smoke.py", "--infer"],
      { timeout: 75000, maxBuffer: 65536, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const kind = stderr.match(/^([A-Za-z]+Error):/m)?.[1];
          console.error(
            "MLX inference failed",
            kind ?? error.signal ?? error.code,
          );
          return res.writeHead(503).end();
        }
        try {
          const output = JSON.parse(stdout);
          liveReply = output.text;
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: { role: "assistant", content: output.text },
                  finish_reason: output.reason,
                },
              ],
            }),
          );
        } catch {
          res.writeHead(502).end();
        }
      },
    );
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(JSON.stringify(msg.messages));
    return;
  }
  if (behavior === "cpu" && process.env.KERNIVIO_NATIVE_TLS_SMOKE === "1") {
    if (
      msg.model !== "local-1" ||
      msg.messages?.length !== 1 ||
      msg.messages[0].content !== prompt
    )
      return res.writeHead(400).end();
    try {
      const base = join(process.cwd(), ".smoke", "ollama02");
      const result = await nativeChat(
        {
          kind: "llama.cpp",
          executable: join(base, "lib", "ollama", "llama-server.exe"),
          weights: join(
            base,
            "models",
            "blobs",
            "sha256-20693aeb02c63304e263a72453b6ab89e1c700a87c6948cac523ac1e6f7cade0",
          ),
        },
        prompt,
        signal,
        scope,
        yes,
      );
      liveReply = result.text;
      return res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: result.text },
              finish_reason: result.truncated ? "length" : "stop",
            },
          ],
        }),
      );
    } catch {
      return res.writeHead(503).end();
    }
  }
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { role: "assistant", content: msg.model + " reply" },
          finish_reason: behavior === "limit" ? "length" : "stop",
        },
      ],
    }),
  );
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("fixture");
  target = {
    kind: "compatible",
    port: addr.port,
    model: "local-1",
    token: key,
    certificate: identity.cert,
  };
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

if (process.env.KERNIVIO_MLX_SMOKE === "1") {
  it("transports a live MLX-LM reply through the authenticated Apple Silicon gateway", async () => {
    expect(process.platform).toBe("darwin");
    expect(process.arch).toBe("arm64");
    expect(process.env.HF_HUB_OFFLINE).toBe("1");
    behavior = "mlx";
    const start = performance.now();
    try {
      const result = await nativeChat(
        { ...target, kind: "mlx", model: "default_model" },
        mlxPrompt,
        signal,
        scope,
        yes,
      );
      expect(result.text.trim().length).toBeGreaterThan(0);
      expect(result.text === liveReply).toBe(true);
      console.log(
        "MLX CPU ms",
        Math.round(performance.now() - start),
        "exact digit",
        result.text.trim() === "4",
        "truncated",
        result.truncated,
      );
    } finally {
      behavior = "ok";
      liveReply = undefined;
    }
  }, 100000);
}

if (process.env.KERNIVIO_NATIVE_TLS_SMOKE === "1") {
  it("transports a real CPU reply over the authenticated HTTPS fixture", async () => {
    behavior = "cpu";
    try {
      const result = await nativeChat(target, prompt, signal, scope, yes);
      expect(result.text.length).toBeGreaterThan(0);
      expect(result.text === liveReply).toBe(true);
    } finally {
      behavior = "ok";
      liveReply = undefined;
    }
  }, 100000);
}

it("gates native routes by platform, window trust and WSL", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    expect(
      nativeAvailability("compatible", scope(), platform, "x64", false),
    ).toBeUndefined();
    expect(
      !nativeAvailability("llama.cpp", scope(), platform, "x64", false),
    ).toBe(platform === "win32");
    expect(!nativeAvailability("mlx", scope(), platform, "arm64", false)).toBe(
      platform === "darwin",
    );
    expect(
      nativeAvailability("compatible", scope(), platform, "x64", true),
    ).toMatch(/WSL/);
  }
  expect(nativeAvailability("mlx", scope(), "darwin", "x64", false)).toMatch(
    /Silicon/,
  );
  expect(
    nativeAvailability("compatible", scope(), "freebsd", "x64", false),
  ).toMatch(/Unsupported/);
});
it("refuses an untrusted or remote window before approval and rechecks after it", async () => {
  const approve = vi.fn(yes);
  for (const ctx of [
    { trusted: false, remote: false },
    { trusted: true, remote: true },
  ])
    await expect(
      nativeChat(target, prompt, signal, () => ctx, approve),
    ).rejects.toThrow(/trusted/);
  expect(approve).not.toHaveBeenCalled();
  let trusted = true;
  await expect(
    nativeChat(
      target,
      prompt,
      signal,
      () => ({ trusted, remote: false }),
      async () => {
        trusted = false;
        return true;
      },
    ),
  ).rejects.toThrow(/trusted/);
  await expect(
    nativeChat(target, prompt, signal, scope, async () => false),
  ).rejects.toThrow(/declined/);
});
it("rejects wrong TLS identity, weak credentials, invalid addresses and oversized prompts", async () => {
  const start = prompts;
  for (const change of [
    { token: "short" },
    { port: 80 },
    { port: 65536 },
    { model: "../remote" },
    { model: "not-installed" },
    { certificate: tlsIdentity().cert },
    { child: true },
    { certificate: "invalid" },
  ]) {
    await expect(
      nativeChat({ ...target, ...change }, prompt, signal, scope, yes),
    ).rejects.toThrow();
  }
  await expect(
    nativeChat(target, "a".repeat(769), signal, scope, yes),
  ).rejects.toThrow(/short/);
  expect(prompts).toBe(start);
});
it("requires a negative auth check before releasing any prompt", async () => {
  const start = prompts;
  behavior = "open";
  try {
    await expect(
      nativeChat(target, prompt, signal, scope, yes),
    ).rejects.toThrow(/reject invalid/);
    expect(prompts).toBe(start);
  } finally {
    behavior = "ok";
  }
});
it("stops when trust is revoked after the credential probe", async () => {
  const start = prompts;
  let checks = 0;
  await expect(
    nativeChat(
      target,
      prompt,
      signal,
      () => ({ trusted: ++checks < 4, remote: false }),
      yes,
    ),
  ).rejects.toThrow(/scope changed/);
  expect(prompts).toBe(start);
});
it("rejects a wrong bearer token and enforces the MLX platform constraint", async () => {
  await expect(
    nativeChat(
      { ...target, token: randomBytes(32).toString("hex") },
      prompt,
      signal,
      scope,
      yes,
    ),
  ).rejects.toThrow(/refused/);
  const mlx = { ...target, kind: "mlx" as const, model: "default_model" };
  if (process.platform === "darwin" && process.arch === "arm64") {
    await expect(
      nativeChat(mlx, prompt, signal, scope, yes),
    ).resolves.toMatchObject({ text: "default_model reply" });
    await expect(
      nativeChat({ ...mlx, model: "other" }, prompt, signal, scope, yes),
    ).rejects.toThrow(/preloaded/);
  } else {
    await expect(nativeChat(mlx, prompt, signal, scope, yes)).rejects.toThrow(
      /Apple Silicon/,
    );
  }
});
it("bounds TLS requests, prevents redirects and recovers only on a fresh request", async () => {
  const initial = prompts;
  try {
    for (behavior of ["crash", "redirect", "oversize", "invalid"]) {
      await expect(
        nativeChat(target, prompt, signal, scope, yes),
      ).rejects.toThrow();
    }
    expect(prompts - initial).toBe(4);
    behavior = "hang";
    await expect(
      nativeChat(target, prompt, AbortSignal.timeout(150), scope, yes),
    ).rejects.toThrow(/cancelled/);
    behavior = "limit";
    await expect(
      nativeChat(target, prompt, signal, scope, yes),
    ).resolves.toEqual({ text: "local-1 reply", truncated: true });
    behavior = "ok";
    await expect(
      nativeChat(target, prompt, signal, scope, yes),
    ).resolves.toEqual({ text: "local-1 reply", truncated: false });
  } finally {
    behavior = "ok";
  }
});
it.each(["impostor", "disconnect"])(
  "withholds prompts after a child identity failure: %s",
  async (scenario) => {
    let seen = false;
    const impostor = plain(async (req, res) => {
      let text = "";
      for await (const data of req) text += data;
      if (text.includes(prompt)) seen = true;
      if (req.url === "/v1/models") {
        if (scenario === "disconnect") res.setHeader("Connection", "close");
        res.end(
          JSON.stringify({
            data: [{ id: scenario === "disconnect" ? "private" : "wrong" }],
          }),
        );
      } else res.writeHead(401).end();
    });
    impostor.listen(0, "127.0.0.1");
    await once(impostor, "listening");
    try {
      const addr = impostor.address();
      if (!addr || typeof addr === "string") throw Error("fixture");
      await expect(
        exchange(
          { child: true, port: addr.port, model: "private", token: key },
          prompt,
          signal,
        ),
      ).rejects.toThrow(/identity|connection/);
      expect(seen).toBe(false);
    } finally {
      impostor.closeAllConnections();
      impostor.close();
    }
  },
);
it("rejects missing, extra and tampered runtime files before launch", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "kernivio-cpu-"));
  try {
    const exe = join(dir, "llama-server.exe");
    await writeFile(exe, "invalid");
    await expect(verifyNativePackage(exe, exe, signal)).rejects.toThrow(
      /missing/,
    );
    for (const file of Object.keys(cpuFiles))
      await writeFile(join(dir, file), "invalid");
    await expect(verifyNativePackage(exe, exe, signal)).rejects.toThrow(
      /Unverified/,
    );
    await writeFile(join(dir, "extra.dll"), "invalid");
    await expect(verifyNativePackage(exe, exe, signal)).rejects.toThrow(
      /Unexpected/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
