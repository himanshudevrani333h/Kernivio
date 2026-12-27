import * as vscode from "vscode";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  defaults,
  locations,
  planStorage,
  storagePaths,
  archiveBytes,
  unpackedBytes,
  archivePath,
  reserveBytes,
  exists,
  MiB,
  supported,
  runtimeRelease,
  requiredDisk,
  StorageError,
  type StoragePaths,
  type Model,
  type InstallRequest,
} from "@kernivio/inference-core";
import { trusted } from "./context";

const size = (bytes: number) =>
  Math.ceil(bytes / MiB).toLocaleString() + " MiB";
const key = "kernivio.localStorage.v1";
const drive = z.strictObject({
  id: z.string().regex(/^[A-Z]:$/i),
  label: z.string().nullable(),
  fs: z.string().nullable(),
  free: z.number().nonnegative(),
  total: z.number().positive(),
});
export async function localDrives(signal: AbortSignal) {
  const root = process.env.SystemRoot;
  if (!supported || !root || !/^\w:\\windows$/i.test(root)) return [];
  const bin = join(root, "System32");
  const result = await promisify(execFile)(
    join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $d=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{id=$_.DeviceID; label=$_.VolumeName; fs=$_.FileSystem; free=$_.FreeSpace; total=$_.Size} }); ConvertTo-Json -InputObject $d -Compress",
    ],
    {
      cwd: bin,
      windowsHide: true,
      signal,
      timeout: 15000,
      maxBuffer: 65536,
      env: {
        SystemRoot: root,
        windir: root,
        PATH: bin,
        PSModulePath: join(bin, "WindowsPowerShell", "v1.0", "Modules"),
      },
    },
  );
  return z
    .array(drive)
    .parse(JSON.parse(result.stdout))
    .sort((a, b) => b.free - a.free);
}
async function browse(title: string) {
  const [uri] =
    (await vscode.window.showOpenDialog({
      title,
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
    })) ?? [];
  if (uri?.scheme === "file" && !uri.authority && trusted()) return uri.fsPath;
  return undefined;
}
export function savedStorage(context: vscode.ExtensionContext) {
  return storagePaths.safeParse(context.globalState.get(key)).data;
}
export async function configureStorage(
  context: vscode.ExtensionContext,
  model: Model,
  signal: AbortSignal,
) {
  if (!trusted()) return;
  const drives = await localDrives(signal).catch(() => []);
  const home = homedir();
  const previous = savedStorage(context);
  const options = [
    ...(previous
      ? [
          {
            label: "Use saved folders",
            description: previous.models,
            paths: previous,
          },
        ]
      : []),
    { label: "Use my home folder", description: home, paths: defaults(home) },
    ...drives.map((d) => ({
      label:
        d.id +
        " " +
        (d.label ?? "") +
        " · " +
        (d.fs ?? "unknown") +
        (process.env.SystemRoot?.toLowerCase().startsWith(d.id.toLowerCase())
          ? " · system"
          : ""),
      description: size(d.free) + " free of " + size(d.total),
      paths: defaults(d.id + "\\"),
    })),
    {
      label: "Browse for a folder…",
      description: "Create a Kernivio folder at the chosen location",
      paths: undefined,
    },
  ];
  const choice = await vscode.window.showQuickPick(options, {
    title: "Kernivio · Choose local storage",
    placeHolder:
      "Drives are sorted by free space. Folder access is checked before approval.",
  });
  if (!choice || !trusted()) return;
  const base = choice.paths
    ? undefined
    : await browse("Choose a parent folder for Kernivio");
  const paths = choice.paths ?? (base ? defaults(base) : undefined);
  if (!paths) return;
  for (;;) {
    signal.throwIfAborted();
    const plan = await planStorage(paths, model.bytes);
    const review = await vscode.window.showQuickPick(
      [
        ...(plan.ready
          ? [
              {
                label: "Use these folders",
                key: undefined,
                description:
                  "Review the installation before anything is written",
              },
            ]
          : []),
        ...locations.map((k) => ({
          label: "Change " + k + "…",
          description: paths[k],
          key: k,
        })),
      ],
      {
        title:
          "Kernivio · " +
          (plan.ready ? "Storage fits" : "Choose a location with more space"),
        placeHolder: plan.volumes
          .map(
            (v) => size(v.free) + " free · " + size(v.required) + " required",
          )
          .join(" | "),
      },
    );
    if (!review || !trusted()) return;
    if (!review.key) {
      await context.globalState.update(key, paths);
      return paths;
    }
    const chosen = await browse("Choose a parent folder for " + review.key);
    if (chosen) paths[review.key] = defaults(chosen)[review.key];
  }
}
export async function approveInstall(
  paths: StoragePaths,
  model: Model,
): Promise<InstallRequest | undefined> {
  const cached = await exists(archivePath(paths));
  const runtime = await exists(
    join(paths.runtime, "ollama-" + runtimeRelease.version),
  );
  const plan = await planStorage(paths, model.bytes, runtime);
  if (!plan.ready)
    throw new StorageError(
      "Storage changed. Review the selected folders and free space.",
    );
  const label = "Approve local setup";
  const approved = await vscode.window.showInformationMessage(
    "Set up Ollama " + runtimeRelease.version + " and " + model.name + "?",
    {
      modal: true,
      detail: [
        runtime
          ? "Verify and start the installed runtime."
          : cached
            ? "Verify and extract the cached official Windows archive."
            : "Download the official Windows archive · " + size(archiveBytes),
        runtimeRelease.url,
        "SHA-256 " + runtimeRelease.sha,
        "Runtime · " + size(unpackedBytes) + " extracted",
        model.license +
          " · " +
          model.name +
          " · up to " +
          size(model.bytes) +
          " from registry.ollama.ai",
        "Revision " + model.digest,
        "Model and temporary space · " +
          size(requiredDisk(model)) +
          " · safety reserve " +
          size(reserveBytes) +
          " per volume",
        ...locations.map((k) => k + " · " + paths[k]),
        ...plan.volumes.map(
          (v) =>
            size(v.free) +
            " free · " +
            size(v.required) +
            " required · " +
            size(v.free - v.required) +
            " remaining after reserve",
        ),
        "Starts a private loopback server on port 11434. It stops when this extension host closes. No system-wide changes. Reuse existing verified files where possible.",
      ].join("\n"),
    },
    label,
  );
  if (approved !== label || !trusted()) return;
  return {
    paths,
    model,
    approved: true,
    source: cached || runtime ? "cache" : "download",
  };
}
