// Opt-in Windows developer fixture only. Never download or install a runtime here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { spawn } from "node:child_process";
const dir = fileURLToPath(new URL("../.smoke/ollama02/", import.meta.url));
const exe = join(dir, "ollama.exe");
if (
  process.platform !== "win32" ||
  createHash("sha256").update(readFileSync(exe)).digest("hex") !==
    "78b3535503c3a79d6b8cd6eb1ae5819497b31b4ce73eac458a7c0bb1be1130ff"
)
  throw Error("Expected the verified Windows Ollama 0.40.25 test fixture.");
const child = spawn(exe, ["serve"], {
  cwd: dir,
  stdio: "inherit",
  env: {
    SystemRoot: process.env.SystemRoot,
    PATH: join(process.env.SystemRoot, "System32"),
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: dir,
    USERPROFILE: dir,
    OLLAMA_MODELS: join(dir, "models"),
    OLLAMA_HOST: "127.0.0.1:11434",
    OLLAMA_NO_CLOUD: "1",
    OLLAMA_MAX_LOADED_MODELS: "1",
    OLLAMA_NUM_PARALLEL: "1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
  },
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
process.once("SIGINT", () => child.kill());
