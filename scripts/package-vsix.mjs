import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, candidate, inspectVsix, root } from "./vsix-audit.mjs";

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
await createVSIX({
  cwd: app,
  packagePath: candidate,
  dependencies: false,
  allowMissingRepository: true,
});
const result = await inspectVsix(candidate);
console.log(
  "Audited development VSIX",
  result.version,
  result.entries,
  "entries, SHA-256",
  result.sha256,
);
