import { createRequire } from "node:module";
import {
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  app,
  candidate,
  inspectVsix,
  root,
  marketplaceCandidate,
  marketplaceFiles,
  inputName,
  inputBytes,
} from "./vsix-audit.mjs";

const { createVSIX } = createRequire(join(app, "package.json"))("@vscode/vsce");
// VSCE uses this to sort entries and fix their ZIP timestamps. Keep local
// development packages reproducible without changing the caller's time zone.
process.env.TZ = "UTC";
process.env.SOURCE_DATE_EPOCH = "946684800";
if (
  !readFileSync(join(root, "LICENSE")).equals(
    readFileSync(join(app, "LICENSE.txt")),
  )
)
  throw Error("The extension license must match the project LICENSE");
const marketplace = process.argv[2] === "--marketplace";
if (process.argv.length !== (marketplace ? 3 : 2))
  throw Error("Expected only optional --marketplace");
const output = marketplace ? marketplaceCandidate : candidate;
const temp = realpathSync(tmpdir());
const work = mkdtempSync(join(temp, "kernivio-package-"));
try {
  const cwd = marketplace ? join(work, "extension") : app;
  if (marketplace) {
    // Build outside the workspace. Never change the source publisher or use
    // the editor's development profile to prepare a release.
    for (const name of marketplaceFiles) {
      const path = join(cwd, inputName(name));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, inputBytes(name, true), { flag: "wx" });
    }
    writeFileSync(
      join(cwd, ".vscodeignore"),
      readFileSync(join(app, ".vscodeignore"), "utf8") + "\n!CHANGELOG.md\n",
      { flag: "wx" },
    );
  }
  const archive = join(work, "candidate.vsix");
  await createVSIX({ cwd, packagePath: archive, dependencies: false });
  const result = await inspectVsix(archive, undefined, marketplace);
  copyFileSync(archive, output);
  console.log(
    marketplace ? "Audited Marketplace VSIX" : "Audited development VSIX",
    result.version,
    result.entries,
    "entries, SHA-256",
    result.sha256,
  );
} finally {
  if (dirname(work) !== temp || realpathSync(work) !== work)
    throw Error("Unexpected packaging directory");
  rmSync(work, { recursive: true, force: true, maxRetries: 4 });
}
