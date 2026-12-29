import { profile } from "@kernivio/hardware-profiler";
import {
  Ollama,
  registry,
  embeddingModel,
  visionModel,
  inventoryOf,
  discoverRuntime,
  rankLocal,
  admissionBytes,
  MiB,
  type RoleProof,
  type Inventory,
  type RuntimeSnapshot,
} from "@kernivio/inference-core";
import { readinessFor } from "./modes";
import { displayMemory } from "@kernivio/hardware-profiler";
import * as vscode from "vscode";
import { trusted } from "./context";

export function matches(proof: RoleProof, state: Inventory) {
  const model = registry.find((m) => m.digest === proof.digest);
  const rows = state.installed.filter((m) => m.name === model?.name);
  return (
    !!model &&
    proof.runtimeVersion === state.version &&
    rows.length === 1 &&
    rows[0]?.digest === proof.digest
  );
}
export function modesFor(
  proof?: RoleProof,
  agent?: RoleProof,
  inventory?: Inventory,
  offline = false,
) {
  const memory = !!(
    inventory &&
    agent?.agent &&
    matches(agent, inventory) &&
    !rankLocal("agent", 1536, inventory, displayMemory(), { pin: agent.digest })
      .length
  );
  return readinessFor({
    trusted: vscode.workspace.isTrusted,
    remote: !!vscode.env.remoteName,
    folder: !!vscode.workspace.workspaceFolders?.length,
    offline,
    proof,
    agent,
    memory,
    changed: !!(inventory && proof && !matches(proof, inventory)),
    agentChanged: !!(inventory && agent && !matches(agent, inventory)),
  });
}

export async function diagnose(
  context: vscode.ExtensionContext,
  proof?: RoleProof,
  agent?: RoleProof,
  last?: RoleProof,
) {
  const signal = AbortSignal.timeout(20000);
  const client = new Ollama();
  const hw = await profile(
    vscode.env.remoteName ? "remote" : "local",
    signal,
  ).catch(() => undefined);
  const runtime: RuntimeSnapshot | undefined = trusted()
    ? await discoverRuntime((s) => client.inspect(s), signal).catch(
        () => undefined,
      )
    : undefined;
  const inventory =
    runtime?.status === "online" ? inventoryOf(runtime) : undefined;
  const catalog = [...registry, embeddingModel, visionModel];
  const models = await Promise.all(
    catalog.map(async (m) => {
      const installed =
        inventory?.installed.some((i) => i.digest === m.digest) ?? false;
      const report =
        installed && "capabilities" in m
          ? await client.modelInfo(m, signal).catch(() => null)
          : null;
      const running =
        inventory?.running.some((i) => i.digest === m.digest) ?? false;
      const requiredBytes =
        "capabilities" in m
          ? admissionBytes(m, m.context, running, !installed)
          : null;
      return {
        requiredBytes,
        budgetStatus:
          requiredBytes === null || hw?.freeBytes == null
            ? "unknown"
            : hw.freeBytes < requiredBytes
              ? "temporary_memory_pressure"
              : "fits_estimate",
        model: m.name,
        quantization: m.quantization,
        contextBudget: m.context,
        digest: m.digest,
        installed,
        running,
        declared:
          "capabilities" in m
            ? ["chat", "fim"]
            : m === embeddingModel
              ? ["embedding"]
              : ["vision"],
        reported: report,
      };
    }),
  );
  const modeStates = modesFor(proof, agent, inventory, !inventory);
  const verified = !!inventory && !!proof && matches(proof, inventory);
  const roles = {
    chat: verified ? proof?.digest : null,
    agent: modeStates.agent.state === "Available" ? agent?.digest : null,
    autocomplete: verified && proof?.autocomplete ? proof.digest : null,
    embeddings:
      verified &&
      proof?.embeddings &&
      runtime?.status === "online" &&
      runtime.installed.includes(embeddingModel.digest)
        ? embeddingModel.digest
        : null,
    vision:
      verified &&
      proof?.vision &&
      runtime?.status === "online" &&
      runtime.installed.includes(visionModel.digest)
        ? visionModel.digest
        : null,
  };
  const report = JSON.stringify(
    {
      extension: context.extension.packageJSON.version,
      system: process.platform,
      hostArch: process.arch,
      translated: hw?.details?.emulated ?? null,
      logicalCPUs: hw?.threads ?? null,
      totalMiB: hw?.ramBytes ? Math.floor(hw.ramBytes / MiB) : null,
      memoryBytes: hw?.details?.memory ?? null,
      availableMiB:
        hw?.freeBytes == null ? null : Math.floor(hw.freeBytes / MiB),
      unified: hw?.unified ?? null,
      adapters:
        hw?.gpus?.map((g) => ({
          hint: g.backendHint,
          dedicatedBytes: g.dedicatedBytes,
        })) ?? null,
      backend: "Ollama · acceleration unconfirmed",
      runtime: inventory?.version.match(/^\d+\.\d+\.\d+/)?.[0] ?? null,
      endpoint: trusted() ? "loopback" : "not probed",
      connection: runtime?.status ?? "unknown",
      otherModels: runtime?.status === "online" ? runtime.rejected : null,
      models,
      selected: proof?.digest ?? null,
      roles,
      verifiedChat: verified,
      verification: last?.evidence ?? agent?.evidence ?? null,
      lastDigest: last?.digest ?? agent?.digest ?? null,
      workspaceTrusted: vscode.workspace.isTrusted,
      remote: !!vscode.env.remoteName,
      flags: {
        agentFeatureFlag: "none",
        requiresSessionProof: true,
        autocomplete:
          vscode.workspace
            .getConfiguration("kernivio")
            .get("autocomplete.enabled") === true,
      },
      modes: modeStates,
    },
    null,
    2,
  );
  const doc = await vscode.workspace.openTextDocument({
    language: "json",
    content: report,
  });
  await vscode.window.showTextDocument(doc, { preview: true });
  const copy = "Copy Diagnostic Report";
  void vscode.window
    .showInformationMessage(
      "This local report includes model IDs and system metrics. Review it before sharing.",
      copy,
    )
    .then(async (selected) => {
      if (selected === copy) await vscode.env.clipboard.writeText(report);
    });
}
