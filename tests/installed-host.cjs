const vscode = require("vscode");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync, realpathSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

exports.run = async () => {
  const expected = JSON.parse(process.env.KERNIVIO_INSTALL_CHECK);
  const ext = vscode.extensions.getExtension("kernivio-dev.kernivio-extension");
  assert.ok(ext);
  assert.equal(
    dirname(realpathSync(ext.extensionPath)),
    realpathSync(expected.extensions),
  );
  assert.equal(ext.packageJSON.version, expected.version);
  const data = readFileSync(join(ext.extensionPath, "dist", "extension.js"));
  assert.equal(createHash("sha256").update(data).digest("hex"), expected.main);
  if (expected.icon) {
    assert.equal(ext.packageJSON.icon, "media/kernivio.png");
    const icon = readFileSync(join(ext.extensionPath, ext.packageJSON.icon));
    assert.equal(
      createHash("sha256").update(icon).digest("hex"),
      expected.icon,
    );
  } else {
    assert.equal(ext.packageJSON.icon, undefined);
  }
  // Reuse the sidebar, hardware and optional real model checks. The only
  // extension in development mode should be the empty test driver.
  await require("./host.cjs").run();
  assert.ok(ext.isActive);
  assert.equal(ext.exports.native, undefined);
  writeFileSync(
    expected.marker,
    JSON.stringify({
      version: ext.packageJSON.version,
      inference: process.env.KERNIVIO_LOCAL_SMOKE === "1",
    }),
    { flag: "wx" },
  );
};
