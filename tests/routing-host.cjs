const vscode = require("vscode");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
module.exports = async () => {
  // Allow VS Code's initial activation burst to settle on constrained hosts.
  if (process.env.KERNIVIO_COLD_SMOKE === "1") {
    const os = require("node:os");
    const start = Date.now();
    while (os.freemem() < 1100 * 1048576 && Date.now() - start < 60000)
      await wait(1000);
    const response = await fetch("http://127.0.0.1:11434/api/ps", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.ok);
    const { models } = await response.json();
    assert.deepEqual(models, [], "Expected cold runtime");
    console.log(
      "Router host cold wait ms",
      Date.now() - start,
      "free MiB",
      Math.floor(os.freemem() / 1048576),
    );
  }
  const start = Date.now();
  const pending = vscode.commands.executeCommand("kernivio.sequential");
  await wait(900);
  await vscode.commands.executeCommand("quickInput.accept");
  const result = await pending;
  const route = await vscode.commands.executeCommand("kernivio.routing");
  console.log(
    "Router host last route",
    route?.task,
    route?.model?.name,
    route?.pressure,
    route?.context,
    route?.reason,
  );
  assert.equal(result, true);
  const doc = vscode.window.activeTextEditor.document;
  assert.equal(doc.uri.scheme, "kernivio-draft");
  assert.equal(doc.isDirty, false);
  const stages = doc
    .getText()
    .match(/^(PLAN|EDIT|REVIEW) · qwen2\.5-coder:.+$/gm);
  assert.deepEqual(
    stages?.map((s) => s.split(" ")[0]),
    ["PLAN", "EDIT", "REVIEW"],
  );
  assert.equal(route.task, "review");
  assert.ok([1024, 1536, 2048].includes(route.context));
  assert.ok(!JSON.stringify(route).includes("double"));
  console.log(
    "Router host sequential read-only draft and status passed ms",
    Date.now() - start,
  );
};
