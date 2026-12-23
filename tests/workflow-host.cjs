const vscode = require("vscode");
const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
module.exports = async (agent) => {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const file = (name) => vscode.Uri.joinPath(root, name);
  const command = (name, ...args) =>
    vscode.commands.executeCommand("kernivio." + name, ...args);
  const enabled = (name) =>
    ["all", name].includes(process.env.KERNIVIO_WORKFLOW_SMOKE);
  const choose = async (count = 0, delay = 650) => {
    await wait(delay);
    for (let i = 0; i < count; i++) {
      await vscode.commands.executeCommand(
        "workbench.action.quickOpenSelectNext",
      );
      await wait(200);
    }
    await vscode.commands.executeCommand("quickInput.accept");
  };
  const preview = async () => {
    for (let i = 0; i < 100; i++) {
      if (
        vscode.window.tabGroups.all
          .flatMap((g) => g.tabs)
          .some(
            (t) =>
              t.input instanceof vscode.TabInputTextDiff &&
              t.input.original.scheme === "kernivio-diff",
          )
      )
        return;
      await wait(100);
    }
    assert.fail("Missing proposal diff");
  };
  if (enabled("edits")) {
    for (const decision of ["reject", "stale", "apply"]) {
      const editor = await vscode.window.showTextDocument(file("rename.js"));
      const doc = editor.document;
      await wait(200);
      assert.ok(
        await editor.edit((e) =>
          e.replace(new vscode.Range(0, 6, 0, 11), "total"),
        ),
      );
      const task = command("nextEdit");
      await preview();
      assert.equal(doc.lineAt(1).text, "console.log(count);");
      if (decision === "stale") {
        const edit = new vscode.WorkspaceEdit();
        edit.insert(doc.uri, new vscode.Position(0, 0), "// ");
        assert.ok(await vscode.workspace.applyEdit(edit));
      }
      await choose(decision === "reject" ? 0 : 1);
      assert.equal(await task, decision === "apply");
      assert.equal(
        doc.lineAt(1).text,
        decision === "apply" ? "console.log(total);" : "console.log(count);",
      );
      if (decision === "stale") assert.match(doc.lineAt(0).text, /^\/\//);
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand("workbench.action.files.revert");
      console.log("Workflow next edit", decision, "passed");
    }
    const editor = await vscode.window.showTextDocument(file("conflict.js"));
    const task = command("resolveConflict");
    await choose(2, 1200);
    await preview();
    const tab = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .find(
        (t) =>
          t.input instanceof vscode.TabInputTextDiff &&
          t.input.original.scheme === "kernivio-diff",
      );
    const proposed = await vscode.workspace.openTextDocument(
      tab.input.modified,
    );
    assert.equal(
      proposed?.getText().trim(),
      "const n = 2;",
      "incoming preview",
    );
    await choose(1);
    assert.equal(await task, true);
    assert.equal(editor.document.getText().trim(), "const n = 2;");
    await vscode.commands.executeCommand("workbench.action.files.revert");
    console.log("Workflow merge approval passed");
  }
  if (enabled("profiles")) {
    const profile = {
      name: "Concise",
      mode: "ask",
      instructions: "Respond in a single sentence.",
      prompt: "What is a loop in programming?",
    };
    await agent.savePreset(profile);
    assert.deepEqual(await agent.loadPresets(), [profile]);
    await assert.rejects(agent.savePreset(profile));
    const pending = command("profiles");
    await choose(1);
    await choose();
    await choose();
    await pending;
    const doc = vscode.window.activeTextEditor.document;
    assert.equal(doc.uri.scheme, "kernivio-agent");
    assert.match(doc.getText(), /ASK/);
    assert.match(doc.getText(), /Model plan/);
    assert.equal(agent.count(), 0);
    console.log(
      "Workflow profile persistence, prompt reuse and read-only run passed",
    );
  }
  for (const [name, comparison, a, b] of [
    ["reviewStaged", "staged", 2, 3],
    ["reviewWorking", "working", 3, 4],
    ["commitDraft", "staged", 2, 3],
    ["branchSummary", "branch", 1, 2],
    ["prDraft", "branch", 1, 2],
  ]) {
    if (!enabled("git") && !enabled(name)) continue;
    const start = Date.now();
    const pending = command(name);
    if (comparison === "branch") await choose();
    assert.equal(await pending, true, name);
    const doc = vscode.window.activeTextEditor.document;
    assert.equal(doc.uri.scheme, "kernivio-draft");
    const [draft, excerpt] = doc
      .getText()
      .split("Reviewed excerpt (limited to eligible saved changes)\n");
    assert.ok(draft.split("unverified\n\n")[1].trim().length);
    assert.equal(
      excerpt.trim(),
      comparison +
        " amount.js L1\n-const amount = " +
        a +
        ";\n+const amount = " +
        b +
        ";",
    );
    console.log("Workflow", name, "verified ms", Date.now() - start);
  }
  if (enabled("image")) {
    const image = file("circle.png");
    const original = await vscode.workspace.fs.readFile(image);
    const changing = command("describeImage", image);
    await choose();
    await wait(1200);
    await vscode.workspace.fs.writeFile(image, Buffer.from("changed"));
    await choose(1);
    assert.equal(await changing, false);
    await vscode.workspace.fs.writeFile(image, original);
    console.log("Workflow changed image rejected");
    for (const accept of [false, true]) {
      const start = Date.now();
      const pending = command("describeImage", file("circle.png"));
      await choose();
      await choose(accept ? 1 : 0, 1400);
      assert.equal(await pending, accept);
      if (accept) {
        const doc = vscode.window.activeTextEditor.document;
        assert.equal(doc.uri.scheme, "kernivio-draft");
        assert.match(doc.getText(), /red/i);
        assert.match(doc.getText(), /circle/i);
      }
      console.log(
        "Workflow PNG approval",
        accept,
        "verified ms",
        Date.now() - start,
      );
    }
  }
};
