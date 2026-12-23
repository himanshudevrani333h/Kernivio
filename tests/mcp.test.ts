import { it, expect, vi, afterEach } from "vitest";
import {
  discoverMcp,
  type HostScope,
  type McpLaunch,
} from "../packages/agent-core/src/index";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const supported = process.allowedNodeEnvironmentFlags.has("--allow-net");
const signal = new AbortController().signal;
const hash = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");
const fixture = resolve("tests/fixtures/mcp-server.mjs");
async function descriptor(script = fixture) {
  return { transport: "stdio", script, sha256: hash(await readFile(script)) };
}
function host() {
  const scope: HostScope = {
    trusted: true,
    local: true,
    mode: "agent",
    session: Symbol(),
    roots: [0],
  };
  return {
    scope: () => scope,
    approve: vi.fn(
      async (launch: McpLaunch) => launch.executable === process.execPath,
    ),
  };
}
afterEach(() => {
  vi.unstubAllEnvs();
});
it.skipIf(!supported)(
  "bounds a silent child even without user cancellation",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "kernivio-deadline-"));
    try {
      const script = join(dir, "silent.mjs");
      await writeFile(script, "setInterval(()=>{},500)");
      await expect(
        discoverMcp(await descriptor(script), host(), signal),
      ).rejects.toThrow("timed out");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  18000,
);
it("denies network transports, extra launch options and invalid scope before review", async () => {
  const h = host(),
    config = await descriptor();
  for (const input of [
    { ...config, transport: "http", url: "https://example.invalid" },
    { ...config, args: ["--allow-net"] },
    { ...config, env: {} },
    { ...config, sha256: "0".repeat(64) },
  ])
    await expect(discoverMcp(input, h, signal)).rejects.toThrow("denied");
  for (const change of [
    { trusted: false },
    { local: false },
    { mode: "ask" },
    { mode: "plan" },
    { mode: "edit" },
    { roots: [] },
  ]) {
    await expect(
      discoverMcp(
        config,
        { ...h, scope: () => Object.assign({}, h.scope(), change) },
        signal,
      ),
    ).rejects.toThrow();
  }
  expect(h.approve).not.toHaveBeenCalled();
});
it("requires runtime network restrictions and a fresh explicit approval", async () => {
  const h = host();
  h.approve.mockResolvedValue(false);
  await expect(discoverMcp(await descriptor(), h, signal)).rejects.toThrow();
  expect(h.approve).toHaveBeenCalledTimes(supported ? 1 : 0);
});
it.skipIf(!supported)(
  "discovers all advertised categories across a real stdio session with no workspace payload",
  async () => {
    vi.stubEnv("KERNIVIO_PARENT_ONLY", "fixture");
    const h = host(),
      config = await descriptor();
    const result = await discoverMcp(config, h, signal);
    expect(h.approve).toHaveBeenCalledTimes(1);
    expect(h.approve.mock.calls[0]![0].args).toEqual([
      "--permission",
      "--no-allow-net",
      "--allow-fs-read=" + fixture,
      fixture,
    ]);
    expect(result.tools[0]?.name).toBe("echo");
    expect(result.resources.map((item) => item.uri)).toEqual([
      "fixture://local/first",
      "fixture://local/second",
    ]);
    expect(result.prompts[0]?.arguments?.[0]?.required).toBe(true);
    h.approve.mockResolvedValue(false);
    await expect(discoverMcp(config, h, signal)).rejects.toThrow();
    expect(h.approve).toHaveBeenCalledTimes(2);
  },
);
it.skipIf(!supported)(
  "discards revoked sessions and cancellation during pending review",
  async () => {
    const h = host(),
      config = await descriptor();
    h.approve.mockImplementation(async () => {
      h.scope().session = Symbol();
      return true;
    });
    await expect(discoverMcp(config, h, signal)).rejects.toThrow();
    const controller = new AbortController();
    h.approve.mockImplementation(() => {
      controller.abort();
      return new Promise<boolean>(() => {});
    });
    await expect(discoverMcp(config, h, controller.signal)).rejects.toThrow(
      "cancelled",
    );
  },
);
it.skipIf(!supported)(
  "blocks changed scripts, unsolicited requests, malformed frames and excessive output",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "kernivio-mcp-"));
    try {
      const script = join(dir, "fixture.mjs");
      const h = host();
      await writeFile(script, await readFile(fixture));
      h.approve.mockImplementationOnce(async () => {
        await writeFile(script, "// changed");
        return true;
      });
      await expect(
        discoverMcp(await descriptor(script), h, signal),
      ).rejects.toThrow();
      for (const body of [
        'console.log("invalid")',
        'console.log("x".repeat(65536))',
        'console.log(JSON.stringify({jsonrpc:"2.0",id:1,method:"roots/list"}))',
        'console.log(JSON.stringify({jsonrpc:"2.0",id:2,result:{}}))',
      ]) {
        await writeFile(
          script,
          "process.stdin.once('data',()=>{" + body + "})",
        );
        await expect(
          discoverMcp(await descriptor(script), h, signal),
        ).rejects.toThrow("denied");
      }
      await writeFile(script, "setInterval(()=>{},500)");
      const controller = new AbortController();
      h.approve.mockImplementationOnce(async () => {
        setTimeout(() => controller.abort(), 300);
        return true;
      });
      await expect(
        discoverMcp(await descriptor(script), h, controller.signal),
      ).rejects.toThrow("cancelled");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  20000,
);
