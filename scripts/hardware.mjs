import {
  profile,
  diagnostics,
} from "../packages/hardware-profiler/dist/index.js";
import assert from "node:assert/strict";
import os from "node:os";
const start = performance.now();
const data = await profile("local", AbortSignal.timeout(17000));
assert.equal(data.ramBytes, os.totalmem());
assert.equal(data.architecture, os.arch());
assert.equal(data.platform, os.platform());
console.log(diagnostics(data).join("\n"));
console.log("Probe ms:", Math.round(performance.now() - start));
