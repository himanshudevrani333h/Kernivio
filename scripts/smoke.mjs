import { runTests } from "@vscode/test-electron";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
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
  "dist/extension.js",
  "dist/search-worker.mjs",
  "dist/tree-sitter.cjs",
  "dist/tree-sitter.wasm",
  "dist/tree-sitter-typescript.wasm",
  "dist/parser-notices.txt",
  "dist/ui/status.js",
  "dist/ui/chat.css",
]) {
  if (!existsSync(resolve(extensionDevelopmentPath, file)))
    throw Error("Missing VSIX asset: " + file);
}
const symbolFixture =
  process.env.KERNIVIO_SYMBOL_SMOKE === "1" ||
  process.env.KERNIVIO_AGENT_SMOKE === "1"
    ? mkdtempSync(resolve(tmpdir(), "kernivio-symbols-"))
    : undefined;
try {
  if (symbolFixture) {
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
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
    extensionDevelopmentPath,
    extensionTestsPath: resolve("tests/host.cjs"),
    launchArgs: [
      ...(symbolFixture ? [symbolFixture, "--disable-workspace-trust"] : []),
      "--disable-extensions",
      "--disable-telemetry",
      "--skip-welcome",
      "--user-data-dir=" + resolve(temp, "profile"),
      "--extensions-dir=" + resolve(temp, "extensions"),
    ],
  });
} finally {
  if (symbolFixture)
    rmSync(symbolFixture, { recursive: true, force: true, maxRetries: 3 });
}
