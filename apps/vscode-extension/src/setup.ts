import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { profile } from "@kernivio/hardware-profiler";
import {
  verifyRoles,
  discoverRuntime,
  type Goal,
} from "@kernivio/inference-core";
import { modesFor, diagnose, matches } from "./agentDiagnostics";
import { outcomeReason } from "./modes";
import { sampleMemory } from "@kernivio/hardware-profiler";
import {
  approveInstall,
  configureStorage,
  savedStorage,
} from "./storagePicker";
import {
  ManagedRuntime,
  ManagedError,
  StorageError,
  recommend,
  provisionSetup,
} from "@kernivio/inference-core";
import {
  MiB,
  Ollama,
  inventoryOf,
  runPreflight,
  setupProgress,
  setupStore,
  SetupBusy,
  type OnboardingState,
  type SetupEvent,
} from "@kernivio/inference-core";
import { trusted } from "./context";
import {
  setupAction,
  goals,
  setupPanel,
  type SetupAction,
  type SetupPanel,
} from "./setupPanel";
import { outcome, presentation, probeAgent, redSample } from "./guided";
import { routing } from "./routing";
import {
  verifySetup,
  type RoleProof,
  type RoutePolicy,
  type Inventory,
  type Task,
  VerificationError,
  registry,
  available,
} from "@kernivio/inference-core";

type Progress = SetupEvent["progress"];
const count = (p: Progress) =>
  p.completed +
  " of " +
  p.steps.length +
  " steps complete (" +
  p.percent +
  "%)";
const retry = "Run Kernivio: Reassess Hardware to start a fresh check.";

function describe(progress: Progress, updated?: number) {
  const { assessment, steps } = progress;
  const lines = ["Kernivio setup", count(progress), ""];
  for (const [index, step] of steps.entries())
    lines.push(
      index +
        1 +
        ". " +
        step.name +
        " — " +
        step.status +
        (step.reason ? " · " + step.reason : ""),
    );
  lines.push("");
  if (updated !== undefined)
    lines.push("Last checkpoint · " + new Date(updated).toLocaleString());
  const runtime = progress.runtime;
  if (runtime) {
    if (runtime.status === "online") {
      const models = inventoryOf(runtime).installed;
      lines.push(
        "Ollama " + runtime.version + " responded on 127.0.0.1:11434.",
        models.length
          ? "Matching local revisions · " + models.map((m) => m.name).join(", ")
          : "No matching local revisions.",
        "Excluded or unrecognized entries · " + runtime.rejected,
      );
    } else
      lines.push(
        {
          unreachable: "No local service answered. Start Ollama and retry.",
          unresponsive:
            "The local service did not respond reliably. Check Ollama and retry.",
          incompatible:
            "The local endpoint did not return a compatible Ollama inventory. Check the port before proceeding.",
        }[runtime.status],
      );
    lines.push(
      runtime.executableHint
        ? "An executable candidate was found."
        : "No executable was confirmed in the locations checked.",
      "API discovery alone does not confirm the process owner or model directory.",
    );
  }
  if (assessment) {
    const message = {
      candidate: "Available memory met the estimate at the last check.",
      pressure:
        "Free some memory by closing unused applications, then check again.",
      limited:
        "Total memory falls below the estimate for a full-context cold start.",
      unknown:
        "Memory information was incomplete. A fit could not be established.",
    }[assessment.result];
    const size = (value: number | null) =>
      value === null ? "unknown" : Math.floor(value / MiB) + " MiB";
    lines.push(
      message,
      "Available RAM · " +
        size(assessment.freeBytes) +
        "    Total RAM · " +
        size(assessment.ramBytes),
      "Estimated available RAM needed to download the smallest coding model at full context · " +
        Math.ceil(assessment.minimumBytes / MiB) +
        " MiB, including a reserve.",
      "A memory estimate does not verify inference. Run Kernivio: Start Setup to refresh runtime discovery.",
      "Use Kernivio: Manage Models to review your existing local setup.",
      retry,
    );
  } else if (steps.some((step) => step.status === "in progress")) {
    lines.push(
      "Checking this computer. Cancel from the progress notification.",
    );
  } else {
    if (steps.some((step) => step.status === "failed"))
      lines.push("Hardware information was unavailable or invalid.");
    if (steps.some((step) => step.status === "paused"))
      lines.push("The previous check was interrupted.");
    lines.push(retry);
  }
  return lines.join("\n");
}

export function registerSetup(
  context: vscode.ExtensionContext,
  busy: () => boolean,
) {
  const local = new Ollama();
  const manager = new ManagedRuntime(local);
  context.subscriptions.push(manager);
  let web: vscode.Webview | undefined;
  let page: SetupPanel | undefined;
  let proof: RoleProof | undefined;
  let entered = false;
  const goalKey = "kernivio.setupGoal";
  let goal: Goal =
    goals.safeParse(context.globalState.get(goalKey)).data ?? "agent";
  let agentProof: RoleProof | undefined;
  let lastAttempt: RoleProof | undefined;
  const results = new Map<string, RoleProof>();
  const policy = (): RoutePolicy => ({
    pin: context.globalState.get<string>("kernivio.pin"),
    profile:
      context.globalState.get<RoutePolicy["profile"]>("kernivio.profile") ??
      "balanced",
    timings: context.globalState.get<Record<string, number>>(
      "kernivio.timings",
      {},
    ),
  });
  function publish(next: SetupPanel) {
    if (manager.paths && next.page === "complete")
      next.detail[0] = "Model storage · " + manager.paths.models.slice(0, 320);
    if (manager.paths && next.page === "error" && next.operationId)
      next.canInstall = true;
    page = setupPanel.parse({ ...next, goal });
    if (web) void web.postMessage(page);
  }
  function reset() {
    proof = undefined;
    agentProof = undefined;
    entered = false;
    void vscode.commands.executeCommand(
      "setContext",
      "kernivio.chatReady",
      false,
    );
  }
  function invalidate(message: string) {
    reset();
    publish(presentation(setupProgress(), "error", message));
  }
  const allowed = (
    key: "chat" | "agent" | "autocomplete" | "embeddings" | "vision",
  ) =>
    trusted() &&
    entered &&
    (key === "agent"
      ? !!activeAgent()?.agent && !!activeAgent()?.evidence?.strategy
      : !!proof?.[key]);
  function guard(task: Task, inventory: Inventory) {
    const assigned =
      task === "agent" || task === "plan" ? activeAgent() : proof;
    const selected = registry.find((m) => m.digest === assigned?.digest);
    const role =
      task === "completion"
        ? "autocomplete"
        : task === "agent" || task === "plan"
          ? "agent"
          : "chat";
    if (!allowed(role) || !selected || !assigned)
      throw new Error("Verify this feature in Kernivio setup.");
    if (
      inventory.version !== assigned.runtimeVersion ||
      !available(selected, inventory.installed) ||
      inventory.installed.filter((m) => m.name === selected.name).length !== 1
    ) {
      if (role === "agent" && agentProof) {
        agentProof = undefined;
        throw new Error("Agent revision changed. Configure Agent mode again.");
      }
      invalidate(
        "The local runtime or model changed. Check the installation again.",
      );
      throw new Error("Setup changed.");
    }
    return selected.digest;
  }
  const uri = vscode.Uri.parse("kernivio-setup:/Progress.txt");
  const change = new vscode.EventEmitter<vscode.Uri>();
  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
  );
  status.name = "Kernivio setup";
  status.command = "kernivio.showSetupProgress";
  let active: AbortController | undefined;
  let current: string | undefined;
  const root = context.globalStorageUri;

  function storage(notify = true) {
    if (
      !trusted() ||
      vscode.env.uiKind !== vscode.UIKind.Desktop ||
      // Desktop may wrap its local profile in a vscode-userdata URI.
      // Only use the host-provided directory, never a caller-supplied URI.
      !["file", "vscode-userdata"].includes(root.scheme) ||
      root.authority ||
      vscode.workspace.workspaceFolders?.some(
        (folder) => folder.uri.scheme !== "file" || folder.uri.authority,
      )
    ) {
      if (notify)
        void vscode.window.showWarningMessage(
          "Open a trusted local desktop window to check setup.",
        );
      return;
    }
    return setupStore(vscode.Uri.joinPath(root, "setup").fsPath);
  }

  async function display() {
    if (!trusted()) return;
    change.fire(uri);
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(uri),
      { preview: true },
    );
  }

  function problem(error: unknown) {
    void vscode.window.showWarningMessage(
      error instanceof SetupBusy
        ? "Another Kernivio window is checking setup. Try again when it finishes."
        : "Kernivio could not access setup progress. Check local storage and extension version, then retry.",
    );
  }

  async function snapshot(store: NonNullable<ReturnType<typeof storage>>) {
    let state = await store.read();
    if (
      state?.phase === "hardware_scanning" ||
      state?.phase === "hardware_assessment" ||
      state?.phase === "runtime_detection" ||
      state?.phase === "verifying" ||
      (state?.phase === "provisioning" && state.status === "working")
    ) {
      // Only call this interrupted after ruling out a live writer.
      state = await store.exclusive(() => store.read());
    }
    return describe(setupProgress(state), state?.updatedAt);
  }

  async function show() {
    const store = storage();
    if (!store) return;
    try {
      if (!active) {
        const saved = await snapshot(store);
        if (!active) current = saved;
      }
      await display();
    } catch (error) {
      problem(error);
    }
  }

  const activeAgent = () => agentProof ?? proof;
  const getModes = (inventory?: Inventory, offline = false) =>
    modesFor(entered ? proof : undefined, activeAgent(), inventory, offline);
  const diagnoseAgent = () =>
    diagnose(context, proof, activeAgent(), lastAttempt).catch(() =>
      vscode.window.showWarningMessage(
        "Could not open the local diagnostic report.",
      ),
    );
  async function configureAgent(): Promise<boolean> {
    if (!trusted()) {
      if (!vscode.workspace.isTrusted)
        await vscode.commands.executeCommand("workbench.trust.manage");
      else
        void vscode.window.showInformationMessage(
          "Open a local desktop workspace.",
        );
      return false;
    }
    if (active || busy()) return false;
    if (!proof?.chat || !page) {
      await vscode.commands.executeCommand("kernivio.status.focus");
      goal = "agent";
      await check(true);
      return false;
    }
    const previous = page;
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    try {
      const hardware = await profile("local", signal);
      const runtime = await discoverRuntime((s) => local.inspect(s), signal);
      if (
        runtime.status !== "online" ||
        !matches(proof, inventoryOf(runtime))
      ) {
        void vscode.window.showWarningMessage(
          "Reconnect the original local Ollama service and model, then retry. Run Start Setup if the chat revision changed.",
        );
        return false;
      }
      const choices = recommend(
        hardware,
        inventoryOf(runtime),
        { profile: "balanced", timings: policy().timings ?? {} },
        undefined,
        "agent",
        Array.from(results.values()),
      );
      if (!choices.length) {
        void vscode.window.showInformationMessage(
          "No compatible agent candidate fits the current memory budget. Free memory or check your preferred model.",
        );
        return false;
      }
      const pick = await vscode.window.showQuickPick(
        choices.map((c) => ({
          label: c.route.model.name,
          description: c.verified
            ? "Verified in this window"
            : c.failed
              ? "Retry verification"
              : c.installed
                ? "Installed · verify locally"
                : "Review download",
          detail:
            Math.ceil(c.route.estimatedBytes / MiB) +
            " MiB estimated · " +
            Math.ceil(c.downloadBytes / MiB) +
            " MiB download · Agent requires passing synthetic tool and edit checks",
          candidate: c,
        })),
        {
          title:
            "Configure Agent mode · " + outcomeReason(lastAttempt ?? proof),
          placeHolder:
            "Choose a model for Agent and Debug. Chat preferences stay unchanged.",
        },
      );
      if (!pick || !trusted()) return false;
      const {
        installed,
        route: { model },
      } = pick.candidate;
      if (!installed) {
        active = undefined;
        await vscode.commands.executeCommand("kernivio.manageModels");
        if (active || busy() || !trusted() || previous !== page) return false;
        active = controller;
      }
      const fresh = await discoverRuntime((s) => local.inspect(s), signal);
      if (
        fresh.status !== "online" ||
        !fresh.installed.includes(model.digest) ||
        !matches(proof, inventoryOf(fresh))
      ) {
        void vscode.window.showWarningMessage(
          "The chosen revision is not available. Check the local installation and retry.",
        );
        return false;
      }
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          cancellable: true,
          title: "Verifying " + model.name + " for Agent",
        },
        async (progress, token) => {
          const sub = token.onCancellationRequested(() => controller.abort());
          try {
            return await routing(context).queue.run("setup", signal, () =>
              verifyRoles(local, fresh, model, signal, {
                agent: probeAgent,
                progress: (role) => progress.report({ message: role }),
              }),
            );
          } finally {
            sub.dispose();
          }
        },
      );
      if (
        !trusted() ||
        signal.aborted ||
        page !== previous ||
        !matches(proof, inventoryOf(result.runtime))
      )
        return false;
      lastAttempt = result.proof;
      results.set(model.digest, result.proof);
      if (
        !result.proof.chat ||
        !result.proof.agent ||
        !result.proof.evidence?.strategy
      ) {
        if (!activeAgent()?.agent) agentProof = result.proof;
        const reason = outcomeReason(result.proof);
        void vscode.window.showWarningMessage(reason);
        if (previous.page === "complete")
          publish({ ...previous, limitation: reason });
        return false;
      }
      agentProof = result.proof;
      publish({
        ...previous,
        agent: true,
        limited: goal === "suggest" && !proof.autocomplete,
        detail: [
          ...previous.detail.filter(
            (line) =>
              !/^Agent and Debug|^Workspace agent|^Another installed option/.test(
                line,
              ),
          ),
          "Agent and Debug · " +
            model.name +
            " · " +
            agentProof.evidence!.strategy,
        ],
      });
      void vscode.window.showInformationMessage(
        "Agent verified with " +
          model.name +
          ". Review and approve each workspace change.",
      );
      return true;
    } catch (e) {
      if (!signal.aborted)
        void vscode.window.showWarningMessage(
          e instanceof VerificationError && e.reason === "pressure"
            ? "Insufficient free memory. Close unused applications and retry."
            : "The local service or revision changed. Check Agent diagnostics and retry.",
        );
      return false;
    } finally {
      if (active === controller) active = undefined;
    }
  }

  async function check(discover = false, resumeGuide?: string) {
    const store = storage();
    if (!store) return;
    if (active) return;
    const prior = resumeGuide
      ? await store.read().catch(() => undefined)
      : undefined;
    if (
      resumeGuide &&
      (active ||
        page?.operationId !== resumeGuide ||
        !page.guide ||
        !storage(false))
    )
      return;
    const previousHardware =
      prior?.phase === "discovered" &&
      prior.operationId === resumeGuide &&
      prior.runtime.status === "unreachable" &&
      Date.now() - prior.updatedAt < 150000
        ? prior.hardware
        : undefined;
    if (discover) {
      if (busy()) return;
      reset();
      publish(
        presentation(setupProgress(), "working", "Checking this computer…"),
      );
    }
    const controller = new AbortController();
    active = controller;
    try {
      const state: OnboardingState = await vscode.window.withProgress(
        {
          title: discover
            ? "Kernivio · Checking local setup"
            : "Kernivio · Checking hardware",
          location: vscode.ProgressLocation.Notification,
          cancellable: true,
        },
        async (progress, token) => {
          const listener = token.onCancellationRequested(() =>
            controller.abort(),
          );
          let percent = 0;
          try {
            if (token.isCancellationRequested) controller.abort();
            return await runPreflight(
              store,
              controller.signal,
              (event) => {
                const p = event.progress;
                const step = p.steps.find(
                  (item) => item.status === "in progress",
                );
                const message = [step?.name, count(p)]
                  .filter(Boolean)
                  .join(" · ");
                if (discover)
                  publish(
                    presentation(
                      p,
                      "working",
                      step?.name ?? "Reading the results…",
                    ),
                  );
                progress.report({ message, increment: p.percent - percent });
                percent = p.percent;
                status.text = "$(sync~spin) Kernivio · " + count(p);
                status.tooltip = message;
                status.show();
                current = describe(p);
                change.fire(uri);
              },
              previousHardware
                ? async () => {
                    const memory = await sampleMemory();
                    return {
                      ...previousHardware,
                      ramBytes: memory.total,
                      freeBytes: memory.free,
                      ...(previousHardware.details
                        ? { details: { ...previousHardware.details, memory } }
                        : {}),
                    };
                  }
                : undefined,
              discover ? (signal) => new Ollama().inspect(signal) : undefined,
            );
          } finally {
            listener.dispose();
          }
        },
      );
      current = describe(setupProgress(state), state.updatedAt);
      if (discover) {
        publish(
          await outcome(state, policy(), undefined, goal, [
            ...results.values(),
          ]),
        );
        change.fire(uri);
        return;
      }
      if (state.phase === "cancelled" || state.phase === "runtime_cancelled") {
        change.fire(uri);
        void vscode.window.showInformationMessage("Kernivio check cancelled.");
      } else await display();
    } catch (error) {
      problem(error);
      if (discover)
        invalidate(
          "The setup checkpoint is unavailable or busy. Check local storage and try again.",
        );
    } finally {
      active = undefined;
      status.hide();
    }
  }

  async function initialize() {
    if (!storage(false)) {
      reset();
      publish(
        presentation(
          setupProgress(),
          "restricted",
          "Open a trusted local desktop window to configure Kernivio.",
        ),
      );
      return;
    }
    if (page && page.page !== "restricted") {
      publish(page);
      return;
    }
    try {
      const state = await storage(false)!.read();
      if (page && page.page !== "restricted") return;
      if (state && "runtime" in state) {
        // Reopening the host cannot silently reuse a persisted permission.
        // A changed inventory must be discovered before another verification.
        const fresh = await local
          .inspect(AbortSignal.timeout(5000))
          .catch(() => undefined);
        if (page && page.page !== "restricted") return;
        if (
          !fresh ||
          state.runtime.status !== "online" ||
          fresh.version !== state.runtime.version ||
          !state.runtime.installed.every((id) =>
            fresh.installed.some((model) => model.digest === id),
          )
        ) {
          const screen = presentation(
            setupProgress(state),
            "error",
            "The local installation needs a fresh check. Your saved conversations are preserved.",
          );
          screen.steps[2]!.status = "action required";
          for (const step of screen.steps.slice(3)) {
            step.status = "pending";
            delete step.reason;
          }
          publish(screen);
          return;
        }
      }
      publish(
        state
          ? await outcome(state, policy(), undefined, goal, [
              ...results.values(),
            ])
          : { ...presentation(), goal },
      );
    } catch {
      invalidate(
        "Could not read saved setup. Check storage permissions and the extension version.",
      );
    }
  }

  async function verify(action: Extract<SetupAction, { action: "verify" }>) {
    const store = storage();
    if (
      !store ||
      active ||
      busy() ||
      page?.page !== "choose" ||
      page.operationId !== action.operationId ||
      !page.candidates.some((c) => c.digest === action.digest)
    )
      return;
    const controller = new AbortController();
    active = controller;
    reset();
    const signal = controller.signal;
    let p = setupProgress();
    for (const [i, step] of page.steps.entries())
      p.steps[i]!.status = step.status;
    p.completed = p.steps.filter(
      (s) => s.status === "completed" || s.status === "skipped",
    ).length;
    p.percent = (p.completed * 100) / p.steps.length;
    const update = (message: string) => {
      publish(presentation(p, "working", message));
      status.text = "$(sync~spin) Kernivio · " + count(p);
      status.tooltip = message;
      status.show();
    };
    update("Rechecking local Ollama…");
    try {
      const state = await routing(context).queue.run("setup", signal, () =>
        verifySetup(
          store,
          new Ollama(),
          action.operationId,
          action.digest,
          signal,
          (event) => {
            p = event.progress;
            current = describe(p);
            change.fire(uri);
            update("Verifying local inference…");
          },
          {
            ...(goal === "plan" || goal === "suggest"
              ? {}
              : { agent: probeAgent }),
            optional: action.optional,
            ...(action.optional ? { image: redSample() } : {}),
            progress: (role) =>
              update("Checking " + role + " with synthetic input…"),
          },
        ),
      );
      if (!storage(false))
        return invalidate("Open a trusted local window to retry.");
      if (state.phase === "evaluated" && state.proof.chat) proof = state.proof;
      if (state.phase === "evaluated") {
        lastAttempt = state.proof;
        results.set(state.proof.digest, state.proof);
      }
      publish(
        await outcome(state, policy(), proof, goal, [...results.values()]),
      );
      current = describe(setupProgress(state), state.updatedAt);
      change.fire(uri);
      if (!web)
        void vscode.window.showInformationMessage(
          proof
            ? page?.limited
              ? "Limited setup. Review unavailable features in Kernivio."
              : "Verification completed. Review your features in Kernivio."
            : "Open Kernivio to review setup.",
        );
    } catch (error) {
      invalidate(
        error instanceof VerificationError
          ? "The installation changed. Check again."
          : "Verification could not finish. Check the runtime and try again.",
      );
    } finally {
      status.hide();
      active = undefined;
    }
  }
  async function install() {
    const store = storage();
    const previous = page;
    if (!store || busy() || !previous?.canInstall || !previous.operationId)
      return;
    const controller = new AbortController();
    active = controller;
    const signal = controller.signal;
    let last = 0;
    try {
      const state = await store.read();
      if (
        !state ||
        !("runtime" in state) ||
        state.operationId !== previous.operationId
      )
        throw new VerificationError("changed");
      const memory = await sampleMemory();
      const options = recommend(
        { ...state.hardware, freeBytes: memory.free, ramBytes: memory.total },
        { installed: [], running: [], version: "0.40.25" },
        policy(),
        undefined,
        goal,
        [...results.values()],
      );
      if (!options.length) {
        const canReset =
          !!(policy().pin || policy().profile === "advanced") &&
          recommend(
            {
              ...state.hardware,
              freeBytes: memory.free,
              ramBytes: memory.total,
            },
            { installed: [], running: [], version: "0.40.25" },
            { profile: "balanced" },
            undefined,
            goal,
          ).length > 0;
        publish({
          ...previous,
          resetPreference: canReset,
          message:
            "No model fits the current memory and profile limits. Close unused applications or review the model preference, then retry.",
        });
        return;
      }
      const pick = await vscode.window.showQuickPick(
        options.map(({ route, tier, downloadBytes }, i) => ({
          label: route.model.name,
          description:
            (i === 0 ? "Recommended · " : "") +
            tier +
            (goal === "agent"
              ? " · Ask, Plan, Edit and Agent require verification. Agent may be unavailable."
              : " · chat and inline suggestions require verification"),
          detail:
            Math.ceil(route.estimatedBytes / MiB) +
            " MiB estimated RAM · " +
            Math.ceil(downloadBytes / MiB) +
            " MiB download",
          model: route.model,
        })),
        { title: "Kernivio · Choose a compatible coding model" },
      );
      if (!pick || !storage(false)) return;
      const paths =
        manager.paths ?? (await configureStorage(context, pick.model, signal));
      if (!paths) return;
      const request = await approveInstall(paths, pick.model);
      if (!request || !storage(false)) return;
      signal.throwIfAborted();
      reset();
      const installed = await provisionSetup(
        store,
        manager,
        state.operationId,
        request,
        signal,
        (s) => local.inspect(s),
        (progress, message, transfer) => {
          const now = Date.now();
          if (
            transfer &&
            transfer.completed !== transfer.total &&
            now - last < 180
          )
            return;
          if (transfer) last = now;
          const screen = presentation(progress, "working", message);
          if (transfer) screen.transfer = transfer;
          publish(screen);
          status.text = "$(sync~spin) Kernivio · " + count(progress);
          status.tooltip = message;
          status.show();
          current = describe(progress);
          change.fire(uri);
        },
      );
      const ready = await outcome(installed, policy(), undefined, goal, [
        ...results.values(),
      ]);
      publish(ready);
      if (ready.candidates.some((c) => c.digest === pick.model.digest)) {
        active = undefined;
        await verify({
          type: "setup",
          action: "verify",
          digest: pick.model.digest,
          optional: false,
          operationId: installed.operationId,
        });
      }
    } catch (error) {
      const message = signal.aborted
        ? "Installation cancelled. Verified files are retained."
        : error instanceof ManagedError || error instanceof StorageError
          ? error.message
          : "Setup could not finish. Check network access, storage permissions and the local service, then retry.";
      const stored = await store.read().catch(() => undefined);
      publish({
        ...previous,
        steps: setupProgress(stored).steps,
        message,
        operationId: stored?.operationId ?? previous.operationId,
      });
    } finally {
      active = undefined;
      status.hide();
    }
  }
  let detecting = false;
  async function receive(raw: unknown) {
    const parsed = setupAction.safeParse(raw);
    if (!parsed.success) return;
    const a = parsed.data;
    if (a.action === "status") return initialize();
    if (a.action === "cancel") {
      active?.abort();
      return;
    }
    if (a.action === "diagnose") return diagnoseAgent();
    if (a.action === "trust")
      return vscode.commands.executeCommand("workbench.trust.manage");
    if (!storage() || active) return;
    if (a.action === "configure") return configureAgent();
    if (a.action === "resetPreference" && page?.resetPreference) {
      await context.globalState.update("kernivio.pin", undefined);
      await context.globalState.update("kernivio.profile", "balanced");
      return check(true);
    }
    if (page?.guide) {
      const previous = page;
      if (a.action === "detectRuntime" && !detecting) {
        detecting = true;
        try {
          const result = await discoverRuntime(
            (s) => local.inspect(s),
            AbortSignal.timeout(3500),
          );
          if (page === previous && result.status === "online")
            await check(true, previous.operationId);
        } catch {
          /* Keep the guide open for a manual retry. */
        } finally {
          detecting = false;
        }
        return;
      }
      if (a.action === "downloadRuntime") {
        const site =
          page.guide === "linux"
            ? "https://docs.ollama.com/linux"
            : "https://ollama.com/download/" + page.guide;
        if (!(await vscode.env.openExternal(vscode.Uri.parse(site))))
          void vscode.window.showWarningMessage(
            "Open " + site + " to install Ollama.",
          );
        return;
      }
      if (a.action === "openRuntime" && process.platform === "darwin") {
        const approval = await vscode.window.showInformationMessage(
          "Launch /Applications/Ollama.app?",
          { modal: true },
          "Open Ollama",
        );
        if (approval === "Open Ollama" && page === previous && storage(false)) {
          try {
            await promisify(execFile)(
              "/usr/bin/open",
              ["/Applications/Ollama.app"],
              { cwd: "/", timeout: 10000, maxBuffer: 8192 },
            );
          } catch {
            void vscode.window.showWarningMessage(
              "Open Ollama from Finder, then select Detect installation again.",
            );
          }
        }
        return;
      }
    }
    if (a.action === "scan") {
      if (a.goal) {
        goal = a.goal;
        await context.globalState.update(goalKey, goal);
      }
      return check(true, page?.guide ? page.operationId : undefined);
    }
    if (a.action === "install") return install();
    if (a.action === "verify") return verify(a);
    if (a.action === "manage") {
      await vscode.commands.executeCommand("kernivio.manageModels");
      return check(true);
    }
    if (
      page?.page === "complete" &&
      proof?.chat &&
      (page.limited ? a.action === "limited" : a.action === "enter")
    ) {
      entered = true;
      void vscode.commands.executeCommand(
        "setContext",
        "kernivio.chatReady",
        true,
      );
      publish({ ...page, page: "chat" });
    }
    return;
  }
  context.subscriptions.push(
    change,
    status,
    { dispose: () => active?.abort() },
    vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
      onDidChange: change.event,
      async provideTextDocumentContent(resource) {
        const store = storage(false);
        if (!store || resource.toString() !== uri.toString()) return;
        if (current !== undefined) return current;
        try {
          return await snapshot(store);
        } catch (error) {
          problem(error);
          return;
        }
      },
    }),
    vscode.commands.registerCommand("kernivio.configureStorage", async () => {
      if (!storage() || busy()) return;
      try {
        const saved = await configureStorage(
          context,
          registry[0]!,
          new AbortController().signal,
        );
        if (saved && savedStorage(context))
          void vscode.window.showInformationMessage(
            "Preferences saved for new managed installations. Existing files have not moved.",
          );
      } catch {
        problem(undefined);
      }
    }),
    vscode.commands.registerCommand("kernivio.diagnoseAgent", diagnoseAgent),
    vscode.commands.registerCommand("kernivio.configureAgent", configureAgent),
    vscode.commands.registerCommand("kernivio.reassessHardware", () => check()),
    vscode.commands.registerCommand("kernivio.startSetup", async () => {
      await vscode.commands.executeCommand("kernivio.status.focus");
      await check(true);
    }),
    vscode.commands.registerCommand("kernivio.showSetupProgress", show),
  );
  return {
    allowed,
    getModes,
    configureAgent,
    diagnoseAgent,
    activeAgent,
    guard,
    initialize,
    busy: () => !!active,
    reconnect: () =>
      invalidate(
        "Local AI is unavailable or changed. Recheck your setup to continue.",
      ),
    bind(view: vscode.Webview) {
      web = view;
      const listener = view.onDidReceiveMessage(receive);
      return {
        dispose() {
          listener.dispose();
          if (web === view) web = undefined;
        },
      };
    },
    test:
      context.extensionMode === vscode.ExtensionMode.Test
        ? { receive, read: () => page }
        : undefined,
  };
}
