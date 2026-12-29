// Runs against the built webview in an isolated Chromium profile. The browser
// uses a private DevTools pipe and a synthetic host, with no debugging port.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.argv[2];
assert.ok(
  binary && isAbsolute(binary),
  "Pass an absolute Chromium executable path",
);
const asset = (name) =>
  readFileSync(
    new URL("../apps/vscode-extension/dist/ui/" + name, import.meta.url),
    "utf8",
  );
const js = asset("status.js"),
  css = asset("chat.css");
const profile = mkdtempSync(join(tmpdir(), "kernivio-ui-"));
const browser = spawn(
  binary,
  [
    "--headless=new",
    "--remote-debugging-pipe",
    "--disable-extensions",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-gpu",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--user-data-dir=" + profile,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
);
const pending = new Map();
let id = 0,
  sessionId,
  buffer = "";
const closed = new Promise((resolve) => {
  browser.once("error", resolve);
  browser.once("exit", resolve);
});
closed.then(() => {
  for (const entry of pending.values()) entry.reject(Error("Browser closed"));
});
browser.stdio[4].setEncoding("utf8").on("data", (data) => {
  const parts = (buffer + data).split("\0");
  buffer = parts.pop();
  for (const part of parts) {
    const packet = JSON.parse(part);
    const request = pending.get(packet.id);
    if (!request) continue;
    pending.delete(packet.id);
    if (packet.error) request.reject(Error(packet.error.message));
    else request.resolve(packet.result);
  }
});
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    pending.set(key, { resolve, reject });
    browser.stdio[3].write(
      JSON.stringify({ id: key, method, params, sessionId }) + "\0",
    );
  });
}
async function read(expression) {
  const reply = await call("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  assert.ok(
    !reply.exceptionDetails,
    reply.exceptionDetails?.exception?.description,
  );
  return reply.result.value;
}
async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (await read("Boolean(" + condition + ")")) return;
    await delay(20);
  }
  assert.fail("Condition not reached: " + condition);
}
async function press(key, modifiers = 0) {
  for (const type of ["keyDown", "keyUp"])
    await call("Input.dispatchKeyEvent", {
      type,
      key,
      code: key,
      modifiers,
      windowsVirtualKeyCode: { Tab: 9, Enter: 13, PageUp: 33 }[key],
      ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
    });
}
const focus = () =>
  read(
    "document.activeElement.getAttribute('aria-label') || document.activeElement.innerText?.slice(0,15)",
  );
const timer = setTimeout(() => browser.kill(), 30000);
try {
  const { targetId } = await call("Target.createTarget", {
    url: "about:blank",
  });
  ({ sessionId } = await call("Target.attachToTarget", {
    targetId,
    flatten: true,
  }));
  await call("Page.bringToFront");
  await call("Emulation.setDeviceMetricsOverride", {
    width: 350,
    height: 540,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  await read(`
    document.head.appendChild(document.createElement("style")).textContent=${JSON.stringify(css)};
    document.body.innerHTML='<main id="root"></main>';
    window.events=[];
    window.acquireVsCodeApi=()=>({postMessage:event=>window.events.push(event)});
    const id="382553c4-6ab4-4243-8283-3bc7c83dcdd4";
    window.state={active:id,sessions:[{id,title:"Sample"}],revision:id,draft:"",mode:"ask",workspace:true,activity:[],
      runtime:{status:"Connected",selection:"Automatic",count:1,detail:"Synthetic"},labels:["Sample file"],notice:"",
      busy:false,canRetry:false,model:"Synthetic",turns:[{question:"Example",answer:"Example line\\n".repeat(80),labels:[],status:"complete"}]};
    window.update=change=>window.postMessage(Object.assign(state,change),"*");
  `);
  await read("(()=>{" + js + "\n})()");
  await until("events[0]?.action==='status'");
  await read(
    `window.setupPage=page=>window.postMessage({type:"setupState",page,message:"",detail:[],candidates:[],agent:true,optional:false,canInstall:false,steps:Array.from({length:8},(_,i)=>({name:"Step "+i,status:"pending"}))},"*");setupPage("welcome")`,
  );
  await until("document.querySelector('.welcome .main-action')");
  assert.equal(
    await read("document.querySelectorAll('textarea,select').length"),
    0,
  );
  await read("document.querySelector('.welcome .main-action').click()");
  await until("events.at(-1)?.action==='scan'");
  await read('setupPage("chat")');
  await until("events.at(-1)?.type==='ready'");
  await read("update({})");
  await until("document.querySelector('.chip')");
  const { nodes } = await call("Accessibility.getFullAXTree");
  const byRole = (role) => nodes.find((node) => node.role.value === role);
  assert.equal(byRole("log").name.value, "Conversation");
  assert.equal(byRole("textbox").name.value, "Message Kernivio");
  assert.match(byRole("textbox").description.value, /Shift\+Enter/);
  await read('update({notice:"Ready"})');
  await until("document.querySelector(\x27[role=status]\x27)");
  assert.ok(
    (await call("Accessibility.getFullAXTree")).nodes.some(
      (n) => n.role.value === "status",
    ),
  );
  await read('update({notice:""})');
  await until("!document.querySelector(\x27[role=status]\x27)");
  for (const label of ["Conversation history", "Delete", "Conversation"]) {
    await press("Tab");
    assert.equal(await focus(), label);
    assert.equal(
      await read("getComputedStyle(document.activeElement).outlineWidth"),
      "2px",
    );
  }
  for (const [width, height] of [
    [240, 430],
    [480, 700],
    [350, 540],
  ]) {
    await call("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await delay(90);
    assert.ok(
      await read(`(()=>{
      const composer=document.querySelector('.composer').getBoundingClientRect();
      const log=document.querySelector('.thread');
      return composer.bottom<=innerHeight && composer.bottom>innerHeight-55 && log.scrollHeight>log.clientHeight &&
        log.getBoundingClientRect().bottom<=composer.top && document.querySelector('.chat').scrollWidth<=innerWidth;
    })()`),
      "composer and scrolling thread at " + width,
    );
  }
  const before = await read("document.activeElement.scrollTop");
  assert.ok(before > 0);
  await press("PageUp");
  await until("document.activeElement.scrollTop < " + before);
  await press("Tab");
  assert.equal(await focus(), "Remove attachment Sample file");
  await press("Enter");
  await until("events.at(-1).type==='detach'");
  await read("update({labels:[]})");
  await until("!document.querySelector('.chip')");
  assert.equal(await focus(), "Message Kernivio");
  await call("Input.insertText", { text: "First" });
  await press("Enter", 8);
  await call("Input.insertText", { text: "Second" });
  await press("Enter");
  await until("events.at(-1).type==='send'");
  assert.equal(await read("events.at(-1).text"), "First\nSecond");
  await read("update({busy:true})");
  await until("document.querySelector('.thread').ariaBusy==='true'");
  assert.equal(await focus(), "Stop");
  await press("Enter");
  await until("events.at(-1).type==='stop'");
  await read("update({busy:false,notice:'Stopped'})");
  await until("document.querySelector('.thread').ariaBusy==='false'");
  assert.equal(await focus(), "Message Kernivio");
  await read('update({notice:""})');
  await until("!document.querySelector(\x27[role=status]\x27)");
  await press("Tab", 8);
  assert.equal(await focus(), "Conversation");
  for (const busy of [true, false]) {
    await read("update({busy:" + busy + "})");
    await until("document.querySelector('.thread').ariaBusy==='" + busy + "'");
    assert.equal(await focus(), "Conversation");
  }
  await read(`
    window.selector=document.querySelector('[aria-label="Agent mode"]');
    window.pickMode=mode=>{selector.value=mode;selector.dispatchEvent(new Event("change",{bubbles:true}))};
    window.readyMode={state:"Available",reason:"Verified",code:"ready",action:"none"};
    const blocked={state:"Temporarily unavailable",reason:"Verification timed out",code:"timeout",action:"retry"};
    update({modes:{ask:readyMode,plan:readyMode,edit:readyMode,agent:blocked,debug:blocked}});
  `);
  await until("selector.options[3]?.text.includes('Temporarily unavailable')");
  assert.equal(
    await read("Array.from(selector.options,o=>o.value).join(',')"),
    "ask,plan,edit,agent,debug",
  );
  await read("pickMode('agent')");
  await until(
    "document.querySelector('.mode-help')?.textContent.includes('Verification timed out')",
  );
  assert.ok(await read("document.querySelector('[aria-label=Send]').disabled"));
  await read("document.querySelector('.mode-help button').click()");
  await until("events.at(-1)?.type==='configureAgent'");
  await read("update({modes:{...state.modes,agent:readyMode}})");
  await until(
    "document.querySelector('.mode-help')?.textContent.includes('Verified')",
  );
  assert.equal(await read("selector.value"), "agent");
  await read(
    "update({turns:[{...state.turns[0],labels:['Plan · Conversation']}]})",
  );
  await until("document.querySelector('.plan-actions button')");
  await read("document.querySelector('.plan-actions button').click()");
  await until(
    "events.at(-1)?.type==='implement' && events.at(-1).revision===state.revision && events.at(-1).turn===0",
  );
  console.log(
    "Passed mode visibility, recovery and plan handoff in the same conversation.",
  );
  console.log(
    "Passed keyboard navigation, transcript scrolling, accessible names, forced colors, detach, send and stop",
  );
} finally {
  clearTimeout(timer);
  browser.stdio[3].end();
  const stop = setTimeout(() => browser.kill(), 2000);
  await closed;
  clearTimeout(stop);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
