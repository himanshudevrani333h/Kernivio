import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
mkdirSync(".smoke", { recursive: true });
const temp = mkdtempSync(resolve(".smoke/run-"));
const vsix = resolve("kernivio-dev.vsix");
if (process.platform === "win32")
  execFileSync("tar", ["-xf", vsix, "-C", temp]);
else execFileSync("unzip", ["-q", vsix, "-d", temp]);
const extensionDevelopmentPath = resolve(temp, "extension");
for (const file of [
  "package.json",
  "LICENSE.txt",
  "media/kernivio.png",
  "media/agent.svg",
  "mcp-local.mjs",
  "dist/extension.js",
  "dist/search-worker.mjs",
  "dist/tree-sitter.cjs",
  "dist/tree-sitter.wasm",
  "dist/tree-sitter-typescript.wasm",
  "dist/parser-notices.txt",
  "dist/third-party-notices.txt",
  "dist/ui/status.js",
  "dist/ui/chat.css",
]) {
  if (!existsSync(resolve(extensionDevelopmentPath, file)))
    throw Error("Missing VSIX asset: " + file);
}
const symbolFixture =
  process.env.KERNIVIO_ROUTING_SMOKE === "1" ||
  process.env.KERNIVIO_MCP_SMOKE === "1" ||
  !!process.env.KERNIVIO_WORKFLOW_SMOKE ||
  process.env.KERNIVIO_REVIEW_SMOKE === "1" ||
  process.env.KERNIVIO_REVIEW_SMOKE === "offline" ||
  process.env.KERNIVIO_SYMBOL_SMOKE === "1" ||
  process.env.KERNIVIO_AGENT_SMOKE === "1"
    ? mkdtempSync(resolve(tmpdir(), "kernivio-symbols-"))
    : undefined;
try {
  if (symbolFixture) {
    if (process.env.KERNIVIO_WORKFLOW_SMOKE) {
      const { default: png } = await import("../tests/fixture-image.cjs");
      writeFileSync(resolve(symbolFixture, "circle.png"), png());
      writeFileSync(
        resolve(symbolFixture, "rename.js"),
        "const count = 1;\nconsole.log(count);\n",
      );
      writeFileSync(
        resolve(symbolFixture, "conflict.js"),
        "<<<<<<< HEAD\nconst n = 1;\n=======\nconst n = 2;\n>>>>>>> feature\n",
      );
      const git = (...args) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.hooksPath=" + resolve(symbolFixture, "no-hooks"),
            ...args,
          ],
          {
            cwd: symbolFixture,
            env: {
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL:
                process.platform === "win32" ? "NUL" : "/dev/null",
            },
          },
        );
      git("init", "-q", "-b", "main");
      for (let i = 1; i <= 4; i++) {
        writeFileSync(
          resolve(symbolFixture, "amount.js"),
          "const amount = " + i + ";\n",
        );
        if (i < 4) git("add", "amount.js");
        if (i < 3) git("commit", "-qm", "fixture " + i);
        if (i === 1) git("checkout", "-qb", "feature");
      }
    }
    if (["1", "offline"].includes(process.env.KERNIVIO_REVIEW_SMOKE))
      writeFileSync(
        resolve(symbolFixture, "review.js"),
        "const divide = (a,b) => a/b;\nconst first = items => items[0];\n" +
          "x".repeat(1001),
      );
    if (process.env.KERNIVIO_AGENT_SMOKE === "1") {
      writeFileSync(
        resolve(symbolFixture, "math.cjs"),
        "module.exports = (a,b) => a-b;\n",
      );
      writeFileSync(
        resolve(symbolFixture, "sum.test.cjs"),
        "const test=require('node:test');const assert=require('node:assert/strict');test('sum',()=>assert.equal(require('./math.cjs')(3,2),5));\n",
      );
    }
    writeFileSync(
      resolve(symbolFixture, "service.ts"),
      "// 🌱\r\nclass Users { save() {} }\r\nclass Orders { save() {} }\r\n",
    );
    writeFileSync(resolve(symbolFixture, "race.ts"), "function locate() {}");
    writeFileSync(
      resolve(symbolFixture, "ignored.ts"),
      "function forbidden() {}",
    );
    writeFileSync(resolve(symbolFixture, ".gitignore"), "ignored.ts");
    writeFileSync(
      resolve(symbolFixture, "billing.ts"),
      "// Send money back to a customer after a cancelled purchase.\nexport function reverseCharge() {}",
    );
    writeFileSync(
      resolve(symbolFixture, "parser.ts"),
      "class ParserOnly { validate() {} }",
    );
  }
  // A terminal inherited from Electron can otherwise launch Code as Node.
  delete process.env.ELECTRON_RUN_AS_NODE;
  if (process.env.KERNIVIO_NATIVE_SMOKE === "1") {
    process.env.KERNIVIO_FIXTURE_SERVER = resolve(
      ".smoke/ollama02/lib/ollama/llama-server.exe",
    );
    process.env.KERNIVIO_FIXTURE_GGUF = resolve(
      ".smoke/ollama02/models/blobs/sha256-20693aeb02c63304e263a72453b6ab89e1c700a87c6948cac523ac1e6f7cade0",
    );
  }
  let vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH;
  if (process.platform === "darwin" && !vscodeExecutablePath) {
    // test-electron 2.x still returns Contents/MacOS/Electron on recent Code
    // builds. Only consider the stable binary alongside the expected path.
    const legacy = await downloadAndUnzipVSCode("stable");
    const current = resolve(dirname(legacy), "Code");
    vscodeExecutablePath = existsSync(legacy) ? legacy : current;
    if (!existsSync(vscodeExecutablePath))
      throw Error("Missing macOS VS Code executable in the downloaded app");
    if (process.env.GITHUB_ACTIONS && vscodeExecutablePath === current)
      console.log("::notice::Selected Contents/MacOS/Code");
  }
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath,
    extensionTestsPath: resolve("tests/host.cjs"),
    launchArgs: [
      ...(process.env.KERNIVIO_NATIVE_ONLY === "1"
        ? ["--disable-gpu", "--disable-updates", "--skip-release-notes"]
        : []),
      ...(symbolFixture ? [symbolFixture, "--disable-workspace-trust"] : []),
      "--disable-extensions",
      "--disable-telemetry",
      "--skip-welcome",
      "--user-data-dir=" + resolve(temp, "profile"),
      "--extensions-dir=" + resolve(temp, "extensions"),
    ],
  });
  if (!(
    process.env.KERNIVIO_NATIVE_SMOKE === "1" &&
    process.env.KERNIVIO_NATIVE_ONLY === "1"
  )) {
    const record = resolve(
      temp,
      "profile",
      "User",
      "globalStorage",
      "kernivio-dev.kernivio-extension",
      "setup",
      "checkpoint.json",
    );
    if (
      !["discovered", "evaluated"].includes(
        JSON.parse(readFileSync(record, "utf8")).phase,
      )
    )
      throw Error("The isolated profile did not retain the hardware check");
    console.log("Setup checkpoint verified in the disposable profile");
  }
} finally {
  if (symbolFixture)
    rmSync(symbolFixture, { recursive: true, force: true, maxRetries: 3 });
}
