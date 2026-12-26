const assert = require("node:assert/strict");
const vscode = require("vscode");
const { setTimeout: wait } = require("node:timers/promises");
module.exports = async function verify(agent, chat) {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const file = (name) => vscode.Uri.joinPath(root, name);
  const read = async (name) =>
    Buffer.from(await vscode.workspace.fs.readFile(file(name))).toString();
  assert.equal(await read("math.cjs"), "module.exports = (a,b) => a-b;\n");
  const commands = await vscode.commands.getCommands();
  for (const command of [
    "kernivio.agent",
    "kernivio.activity",
    "kernivio.rollback",
  ])
    assert.ok(commands.includes(command));
  async function reviewed(task, choices) {
    let done = false;
    const pending = task.finally(() => {
      done = true;
    });
    let previous = "";
    const start = Date.now();
    while (!done && Date.now() - start < 65000) {
      await wait(60);
      const doc = vscode.window.activeTextEditor?.document;
      if (
        !agent.reviewing() ||
        doc?.uri.scheme !== "kernivio-agent" ||
        doc.uri.toString() === previous
      )
        continue;
      previous = doc.uri.toString();
      const choice = choices.shift();
      assert.ok(choice, "unexpected approval");
      assert.ok(doc.getText().includes(choice.match), "incorrect preview");
      if (choice.edit)
        await vscode.workspace.fs.writeFile(
          file("math.cjs"),
          Buffer.from("// concurrent\n"),
        );
      await wait(250);
      if (choice.accept)
        await vscode.commands.executeCommand(
          "workbench.action.quickOpenSelectNext",
        );
      await vscode.commands.executeCommand("quickInput.accept");
    }
    if (!done) agent.cancel();
    const result = await pending;
    assert.equal(choices.length, 0, "missing approvals");
    return result;
  }
  const start = (mode, calls) =>
    agent.start(mode, 0, "synthetic test", async (turn) => {
      if (!turn.step) return JSON.stringify({ plan: "inspect and repair" });
      const call = calls[turn.step - 1];
      return JSON.stringify(call ? { root: 0, ...call } : { answer: "end" });
    });
  // Exercise the adapter that reports progress in the panel. The test
  // uses fixed decisions. Real tool dispatch still runs the file policy.
  const events = [];
  const report = await agent.start(
    "plan",
    0,
    "read a fixture",
    async (turn) =>
      JSON.stringify(
        turn.step === 0
          ? { plan: "Read math" }
          : turn.step === 1
            ? { root: 0, tool: "read", path: "math.cjs" }
            : { answer: "Finished" },
      ),
    {
      signal: new AbortController().signal,
      message: (kind) => events.push(kind),
      progress: (text) => events.push(text),
      model: () => {},
    },
  );
  assert.equal(report.reason, "finished");
  assert.ok(
    events.includes("plan") &&
      events.includes("answer") &&
      events.some((text) => text.includes("read") && text.includes("observed")),
  );
  assert.ok(!events.some((text) => text.includes("module.exports")));
  const initial = chat.stats();
  const cancel = chat.receive({
    type: "task",
    mode: "edit",
    text: "Do not execute",
  });
  await wait(850);
  await vscode.commands.executeCommand("quickInput.accept");
  await cancel;
  assert.equal(chat.stats().turns, initial.turns);
  console.log("Panel progress and task cancellation passed");
  const patch = {
    tool: "patch",
    path: "math.cjs",
    original: "a-b",
    replacement: "a+b",
  };
  const test = { tool: "test", task: "sum.test.cjs" };
  for (const mode of ["ask", "plan"])
    assert.equal((await start(mode, [patch])).reason, "blocked");
  const reads = await start("ask", [
    { tool: "list" },
    { tool: "read", path: "math.cjs" },
    { tool: "diagnostics", path: "service.ts" },
    { tool: "search", query: "reverseCharge" },
    { tool: "symbols", query: "Orders.save" },
  ]);
  assert.equal(reads.repairs, 0);
  assert.equal(reads.steps, 5);
  assert.equal(
    (await reviewed(start("edit", [patch]), [{ match: "math.cjs" }])).reason,
    "blocked",
  );
  const testReview = { match: "--test-reporter=tap", accept: true };
  const repair = await reviewed(
    start("agent", [
      {
        tool: "patch",
        path: "sum.test.cjs",
        original: "'sum'",
        replacement: "'addition'",
      },
      test,
      patch,
    ]),
    [
      { match: "addition", accept: true },
      testReview,
      { match: "a+b", accept: true },
      testReview,
    ],
  );
  assert.deepEqual([repair.passed, repair.edits, repair.repairs], [1, 2, 1]);
  assert.equal(agent.count(), 2);
  const activity = vscode.window.activeTextEditor.document;
  assert.equal(activity.uri.scheme, "kernivio-agent");
  // The editor applies virtual document updates asynchronously after the
  // tool runner settles. Wait for the actual completed result in the editor.
  for (
    let i = 0;
    i < 100 && !activity.getText().includes("test executed exit 0");
    i++
  )
    await wait(50);
  assert.match(activity.getText(), /test executed exit 1/);
  assert.match(activity.getText(), /test executed exit 0/);
  assert.equal(
    await reviewed(agent.undo(0), [{ match: "rollback", accept: true }]),
    "restored",
  );
  assert.match(await read("sum.test.cjs"), /'sum'/);
  assert.equal(
    await reviewed(agent.undo(0), [
      { match: "rollback", accept: true, edit: true },
    ]),
    "conflict",
  );
  assert.equal(await read("math.cjs"), "// concurrent\n");
  console.log(
    "Agent host mode denials, observations, rejection, repair, TAP evidence and rollback conflict passed",
  );
  if (process.env.KERNIVIO_AGENT_MODEL === "1") {
    const live = agent.start(
      "edit",
      0,
      "Create two files in this order. First create first.js with content exactly // alpha. Then create second.js with content exactly // beta. Then finish.",
    );
    const result = await reviewed(live, [
      { match: "// alpha", accept: true },
      { match: "// beta", accept: true },
    ]);
    assert.equal(result.edits, 2);
    assert.equal((await read("first.js")).trim(), "// alpha");
    assert.equal((await read("second.js")).trim(), "// beta");
    console.log("Agent host real local two-file generation passed");
  }
};
