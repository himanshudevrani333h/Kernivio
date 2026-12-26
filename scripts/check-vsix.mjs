import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  candidate,
  marketplaceCandidate,
  inspectVsix,
  root,
} from "./vsix-audit.mjs";

const pnpm = process.env.npm_execpath;
const marketplace = process.argv[2] === "--marketplace";
if (!pnpm || process.argv.length !== (marketplace ? 3 : 2))
  throw Error("Run pnpm run check:vsix with optional --marketplace");
function run(cwd, ...args) {
  execFileSync(process.execPath, [pnpm, ...args], {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
}
async function build(cwd) {
  run(cwd, "exec", "turbo", "run", "build", "--force");
  run(
    cwd,
    "--filter",
    "kernivio-extension",
    "run",
    "vsix",
    ...process.argv.slice(2),
  );
  const archive = basename(marketplace ? marketplaceCandidate : candidate);
  return (await inspectVsix(join(cwd, archive), undefined, marketplace)).sha256;
}

const first = await build(root);
const tempRoot = realpathSync(tmpdir());
const clean = mkdtempSync(join(tempRoot, "kernivio-repro-"));
try {
  // Copy only declared build inputs. Never reuse dist, the working dependency
  // tree, Turbo caches, Git metadata, local models or test profiles.
  const inputs = [
    "LICENSE",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "turbo.json",
    "scripts/package-vsix.mjs",
    "scripts/vsix-audit.mjs",
  ];
  for (const name of [
    "package.json",
    "tsconfig.json",
    "src",
    "README.md",
    "CHANGELOG.md",
    "LICENSE.txt",
    "media/kernivio.png",
    "media/agent.svg",
    "build-search.mjs",
    "build-extension.mjs",
    "notices.mjs",
    "vite.config.mjs",
    "mcp-local.mjs",
    ".vscodeignore",
  ])
    inputs.push(join("apps/vscode-extension", name));
  for (const dir of readdirSync(join(root, "packages"), {
    withFileTypes: true,
  })) {
    if (!dir.isDirectory() || !/^[a-z-]+$/.test(dir.name)) continue;
    for (const name of ["package.json", "tsconfig.json", "src"])
      inputs.push(join("packages", dir.name, name));
  }
  for (const input of inputs)
    cpSync(join(root, input), join(clean, input), { recursive: true });
  run(clean, "install", "--offline", "--frozen-lockfile", "--ignore-scripts");
  const second = await build(clean);
  if (first !== second)
    throw Error("VSIX digests differ between forced builds");
  console.log("Clean offline build produced identical VSIX bytes", second);
} finally {
  if (dirname(clean) !== tempRoot || realpathSync(clean) !== clean)
    throw Error("Unexpected temporary build directory");
  rmSync(clean, { recursive: true, force: true, maxRetries: 4 });
}
