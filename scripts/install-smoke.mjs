// Invoke a local Code installation directly. Never install into a default
// profile, run shell commands or switch to an online installer.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  candidate,
  extensionId,
  inspectVsix,
  marketplaceCandidate,
  marketplaceId,
  root,
} from "./vsix-audit.mjs";

const marketplace = process.argv[2] === "--marketplace";
const target = marketplace ? marketplaceCandidate : candidate;
const expectedId = marketplace ? marketplaceId : extensionId;
const [baseline, checksum, ...extra] = process.argv.slice(marketplace ? 3 : 2);
const cleanOnly =
  marketplace && baseline === "--clean" && process.argv.length === 4;
const ci = cleanOnly && process.env.GITHUB_ACTIONS === "true";
let checkpoint = "locating VS Code";
if (ci) {
  // Report only the fixed step name, without command lines, environment or logs.
  process.on("uncaughtExceptionMonitor", () => {
    console.error("::error::Installed VSIX check failed while " + checkpoint);
  });
}
let code = process.env.VSCODE_EXECUTABLE_PATH;
if (!code && ci) {
  // Reuse the stable editor provisioned by the preceding development-host smoke.
  const { downloadAndUnzipVSCode } = await import("@vscode/test-electron");
  code = await downloadAndUnzipVSCode("stable");
  if (process.platform === "darwin" && !existsSync(code))
    code = join(dirname(code), "Code");
}
if (!code || !isAbsolute(code) || !existsSync(code))
  throw Error("Set VSCODE_EXECUTABLE_PATH to the installed editor executable");
checkpoint = "auditing the release archive";
const current = await inspectVsix(target, undefined, marketplace);
const stages = [["clean", target, current]];
if (!cleanOnly) {
  if (!baseline || !/^[\da-f]{64}$/i.test(checksum ?? "") || extra.length)
    throw Error("Expected a previous local VSIX path and its trusted SHA-256");
  const previous = resolve(baseline);
  const old = await inspectVsix(previous, checksum.toLowerCase(), marketplace);
  if (old.version.localeCompare(current.version, "en", { numeric: true }) >= 0)
    throw Error("Rollback needs an earlier version of this extension");
  stages.push(["rollback", previous, old], ["upgrade", target, current]);
}

// Recent Windows builds put the CLI in a directory named for the build.
checkpoint = "locating the editor CLI";
const home = dirname(code);
const cliPaths = [
  process.platform === "darwin"
    ? resolve(home, "../Resources/app/out/cli.js")
    : join(home, "resources/app/out/cli.js"),
];
if (process.platform === "win32" && !existsSync(cliPaths[0]))
  for (const name of readdirSync(home).filter((n) => /^[a-f0-9]{10}$/.test(n)))
    cliPaths.push(join(home, name, "resources/app/out/cli.js"));
const available = cliPaths.filter(existsSync);
const linuxRunner = ci && process.platform === "linux";
const cli = linuxRunner ? join(home, "bin", "code") : available[0];
if (!cli || !existsSync(cli) || (!linuxRunner && available.length !== 1))
  throw Error("Expected one matching VS Code CLI");
const live = process.env.KERNIVIO_LOCAL_SMOKE === "1";
const env = { ...process.env };
for (const name of Object.keys(env))
  if (/^(VSCODE_|KERNIVIO_|ELECTRON_RUN_AS_NODE$)/i.test(name))
    delete env[name];
Object.assign(env, {
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost",
  NODE_USE_ENV_PROXY: "1",
});
const area = join(root, ".smoke");
mkdirSync(area, { recursive: true });
const test = mkdtempSync(join(area, "install-"));
const extensions = join(test, "extensions"),
  user = join(test, "profile");
const harness = join(test, "driver");
mkdirSync(harness);
writeFileSync(
  join(harness, "package.json"),
  JSON.stringify({
    name: "installation-test",
    version: "0.0.1",
    publisher: "kernivio-test",
    engines: { vscode: "^1.100.0" },
  }),
);
mkdirSync(join(user, "User"), { recursive: true });
writeFileSync(
  join(user, "User", "settings.json"),
  JSON.stringify({
    "update.mode": "none",
    "extensions.autoUpdate": false,
    "extensions.autoCheckUpdates": false,
    "telemetry.telemetryLevel": "off",
    "workbench.startupEditor": "none",
    "http.proxy": "http://127.0.0.1:1",
    "http.noProxy": ["127.0.0.1", "localhost"],
  }),
);
const profile = [
  "--user-data-dir=" + user,
  "--extensions-dir=" + extensions,
  "--disable-telemetry",
  "--disable-updates",
];
function invoke(args) {
  const command = linuxRunner ? cli : code;
  const cliArgs = linuxRunner ? profile : [cli, ...profile];
  return execFileSync(command, [...cliArgs, ...args], {
    env: linuxRunner ? env : { ...env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function installed() {
  return invoke(["--list-extensions", "--show-versions"])
    .split(/\r?\n/)
    .map((line) => line.toLowerCase())
    .filter((line) => line.startsWith(expectedId.toLowerCase() + "@"));
}
checkpoint = "checking the fresh profile";
if (installed().length) throw Error("A fresh profile is required");
for (const [stage, path, pkg] of stages) {
  const start = performance.now();
  // Recheck the selected bytes immediately before invoking the installer.
  await inspectVsix(path, pkg.sha256, marketplace);
  checkpoint = "installing the local VSIX";
  invoke(["--install-extension", path, "--force"]);
  checkpoint = "checking the installed identity";
  const found = installed();
  if (
    found.length !== 1 ||
    found[0] !== expectedId.toLowerCase() + "@" + pkg.version
  )
    throw Error("Unexpected installed version during " + stage);
  const marker = join(test, stage + ".json");
  const launchArgs = [
    ...profile,
    "--new-window",
    "--disable-gpu",
    "--proxy-server=http://127.0.0.1:1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
  ];
  const extensionTestsPath = join(root, "tests/installed-host.cjs");
  const testEnv = {
    ...env,
    KERNIVIO_INSTALL_CHECK: JSON.stringify({
      marker,
      extensions,
      extensionId: expectedId,
      release: marketplace && (stage !== "rollback" || pkg.version === "0.1.0"),
      version: pkg.version,
      main: pkg.main,
      icon: pkg.icon,
    }),
    KERNIVIO_LOCAL_SMOKE: live && stage === "clean" ? "1" : "0",
  };
  checkpoint = "starting the editor and testing the installed extension";
  if (linuxRunner) {
    // Match the standard VS Code launcher used by the Linux development smoke.
    // Only the empty test harness is in development mode.
    const { runTests } = await import("@vscode/test-electron");
    await runTests({
      vscodeExecutablePath: code,
      extensionDevelopmentPath: harness,
      extensionTestsPath,
      extensionTestsEnv: testEnv,
      launchArgs,
    });
  } else {
    execFileSync(
      code,
      [
        ...launchArgs,
        "--skip-welcome",
        "--skip-release-notes",
        "--extensionDevelopmentPath=" + harness,
        "--extensionTestsPath=" + extensionTestsPath,
      ],
      {
        env: testEnv,
        windowsHide: true,
        stdio: "inherit",
        timeout: 155000,
      },
    );
  }
  checkpoint = "verifying installed extension evidence";
  const result = JSON.parse(readFileSync(marker, "utf8"));
  if (
    result.version !== pkg.version ||
    result.inference !== (live && stage === "clean")
  )
    throw Error("Missing installed extension evidence for " + stage);
  console.log(
    "Installed host passed",
    stage,
    result.version,
    "inference",
    result.inference,
    "ms",
    Math.round(performance.now() - start),
  );
}
