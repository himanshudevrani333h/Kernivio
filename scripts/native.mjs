// Development fixture. Uses only the already installed Windows CPU subset.
import { resolve } from "node:path";
import { freemem } from "node:os";
import { writeSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import {
  nativeChat,
  nativeAvailability,
  MiB,
} from "../packages/inference-core/dist/index.js";
const scope = () => ({ trusted: true, remote: false });
const reason = nativeAvailability("llama.cpp", scope());
if (reason) throw Error(reason);
const base = resolve(".smoke/ollama02");
const target = {
  kind: "llama.cpp",
  executable: resolve(base, "lib/ollama/llama-server.exe"),
  weights: resolve(
    base,
    "models/blobs/sha256-20693aeb02c63304e263a72453b6ab89e1c700a87c6948cac523ac1e6f7cade0",
  ),
};
async function run(signal, ready) {
  const started = performance.now();
  while (freemem() < 1152 * MiB && performance.now() - started < 60000)
    await wait(1000);
  console.log(
    "Free MiB",
    Math.floor(freemem() / MiB),
    "wait ms",
    Math.round(performance.now() - started),
  );
  const time = performance.now();
  const result = await nativeChat(
    target,
    "Reply with just the result of 6 times 7 in decimal digits.",
    signal,
    scope,
    async () => true,
    ready,
  );
  console.log(
    "Native CPU chat ms",
    Math.round(performance.now() - time),
    "nonempty",
    !!result.text.trim(),
    "truncated",
    result.truncated,
    "exact",
    result.text.trim() === "42",
  );
  assert.ok(result.text.trim() && !result.truncated);
}
async function closed(port) {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  for (let i = 0; i < 50; i++) {
    const stopped = await new Promise((ok, fail) => {
      const socket = connect(port, "127.0.0.1");
      socket.setTimeout(1000, () => socket.destroy(Error("Socket timeout")));
      socket.on("error", (e) =>
        e.code === "ECONNREFUSED" ? ok(true) : fail(e),
      );
      socket.on("connect", () => {
        socket.destroy();
        ok(false);
      });
    });
    if (stopped) return;
    await wait(100);
  }
  assert.fail("Managed runtime did not release its loopback port");
}
if (process.argv[2] === "simulate-parent-exit") {
  await run(new AbortController().signal, (port) => {
    writeSync(1, "listener " + port + "\n");
    process.exit(19);
  });
} else {
  const fixture = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "simulate-parent-exit"],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  let info = "";
  fixture.stdout.on("data", (buf) => {
    info += buf.toString();
  });
  const [code] = await once(fixture, "close");
  assert.equal(code, 19);
  await closed(Number(/listener (\d+)/.exec(info)?.[1]));
  console.log("Host crash cleanup passed");
  const controller = new AbortController();
  let port;
  await assert.rejects(
    run(controller.signal, (p) => {
      port = p;
      controller.abort();
    }),
    /cancelled/,
  );
  await closed(port);
  console.log("Live cancellation cleanup passed");
  await run(new AbortController().signal, (p) => {
    port = p;
  });
  await closed(port);
  console.log("Fresh launch, authentication and cleanup passed");
}
