import { execFile } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { adapter, type Adapter } from "./schema.js";

const cpuInfo = z.strictObject({
  cores: z.number().int().positive().nullable(),
  vendor: z.string().trim().min(1).max(128).nullable(),
  load: z.number().min(0).max(100).nullable(),
});
type Inventory = {
  translated?: boolean | null;
  cpuInfo?: z.infer<typeof cpuInfo>;
  gpus: Adapter[] | null;
  power: "AC" | "battery" | null;
};
const execute = promisify(execFile);
async function command(file: string, args: string[], signal: AbortSignal) {
  const root = process.env.SystemRoot;
  const env =
    process.platform === "win32"
      ? {
          SystemRoot: root,
          windir: root,
          PATH: root + "\\System32",
          PSModulePath: root + "\\System32\\WindowsPowerShell\\v1.0\\Modules",
        }
      : { PATH: "/usr/bin:/bin", LC_ALL: "C" };
  return (
    await execute(file, args, {
      env,
      cwd: process.platform === "win32" ? root + "\\System32" : "/",
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 512 * 1024,
      signal,
    })
  ).stdout;
}
const windowsScript = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  '$ErrorActionPreference="Stop"',
  "$power=$null",
  "try { Add-Type -AssemblyName System.Windows.Forms; $power=[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus.ToString() } catch {}",
  "$cards=@(Get-CimInstance Win32_VideoController | ForEach-Object {",
  "$mem=$null",
  'try { $key=Get-ItemPropertyValue -LiteralPath ("HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\"+$_.PNPDeviceID) -Name Driver; $mem=Get-ItemPropertyValue -LiteralPath ("HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\"+$key) -Name HardwareInformation.qwMemorySize } catch {}',
  "[PSCustomObject]@{name=$_.Name;driver=$_.DriverVersion;dedicatedBytes=$mem;sharedBytes=$null;backendHint=$null}",
  "})",
  "$cpu=$null",
  "try { $chips=@(Get-CimInstance Win32_Processor); $cpu=@{cores=($chips | Measure-Object NumberOfCores -Sum).Sum;vendor=$chips[0].Manufacturer;load=($chips | Measure-Object LoadPercentage -Average).Average} } catch {}",
  "@{cards=$cards;power=$power;cpu=$cpu} | ConvertTo-Json -Depth 4 -Compress",
].join("\n");
export function windowsInventory(raw: string): Inventory {
  const data = z
    .object({
      cards: z.array(adapter),
      power: z.string().nullable(),
      cpu: cpuInfo.nullish().catch(null),
    })
    .parse(JSON.parse(raw));
  return {
    ...(data.cpu ? { cpuInfo: data.cpu } : {}),
    power:
      data.power === "Online"
        ? "AC"
        : data.power === "Offline"
          ? "battery"
          : null,
    gpus: data.cards.map((g) => ({
      ...g,
      backendHint: /NVIDIA/i.test(g.name) && g.driver ? "NVIDIA driver" : null,
    })),
  };
}
export function appleCards(raw: string): Adapter[] {
  const info = z
    .object({
      SPDisplaysDataType: z.array(
        z.object({
          sppci_model: z.string().optional(),
          _name: z.string().optional(),
          spdisplays_metal: z.string().optional(),
          spdisplays_metalfamily: z.string().optional(),
        }),
      ),
    })
    .parse(JSON.parse(raw));
  return info.SPDisplaysDataType.map((g) =>
    adapter.parse({
      name: g.sppci_model ?? g._name,
      driver: null,
      dedicatedBytes: null,
      sharedBytes: null,
      backendHint:
        /^(?:supported|spdisplays_metal(?:[1-9]|family|_supported))/i.test(
          g.spdisplays_metal ?? g.spdisplays_metalfamily ?? "",
        )
          ? "Metal"
          : null,
    }),
  );
}
async function read(path: string, signal: AbortSignal) {
  return readFile(path, { encoding: "utf8", signal })
    .then((s) => s.trim())
    .catch(() => null);
}
export function parseBytes(raw: string | null) {
  if (!raw || !/^\d+$/.test(raw)) return null;
  return Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}
async function linuxCards(signal: AbortSignal) {
  const entries = await readdir("/sys/class/drm");
  return Promise.all(
    entries
      .filter((name) => /^card\d+$/.test(name))
      .map(async (name) => {
        const path = "/sys/class/drm/" + name + "/device/";
        const driver = await readlink(path + "driver")
          .then((s) => basename(s))
          .catch(() => null);
        const vendor = await read(path + "vendor", signal);
        const device = await read(path + "device", signal);
        const memory = await read(path + "mem_info_vram_total", signal);
        return adapter.parse({
          name: [name, vendor, device].filter(Boolean).join(" "),
          driver,
          dedicatedBytes: parseBytes(memory),
          sharedBytes: null,
          backendHint: driver === "nvidia" ? "NVIDIA driver" : null,
        });
      }),
  );
}
async function linuxPower(signal: AbortSignal) {
  const base = "/sys/class/power_supply/";
  const entries = await readdir(base);
  const sources = await Promise.all(
    entries.map(async (e) => {
      const type = await read(base + e + "/type", signal);
      if (
        type === "Mains" &&
        (await read(base + e + "/online", signal)) === "1"
      )
        return "AC";
      if (
        type === "Battery" &&
        (await read(base + e + "/status", signal)) === "Discharging"
      )
        return "battery";
      return null;
    }),
  );
  return sources.includes("AC")
    ? ("AC" as const)
    : sources.includes("battery")
      ? ("battery" as const)
      : null;
}
export async function inventory(signal: AbortSignal): Promise<Inventory> {
  switch (process.platform) {
    case "win32":
      return windowsInventory(
        await command(
          join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          ["-NoProfile", "-NonInteractive", "-Command", windowsScript],
          signal,
        ),
      );
    case "darwin": {
      const [cards, power, translated] = await Promise.all([
        command(
          "/usr/sbin/system_profiler",
          ["SPDisplaysDataType", "-json"],
          signal,
        )
          .then(appleCards)
          .catch(() => null),
        command("/usr/bin/pmset", ["-g", "batt"], signal).catch(() => ""),
        process.arch === "x64"
          ? command("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], signal)
              .then((value) => value.trim() === "1")
              .catch(() => null)
          : Promise.resolve(false),
      ]);
      return {
        translated,
        gpus: cards,
        power: power.includes("AC Power")
          ? "AC"
          : power.includes("Battery Power")
            ? "battery"
            : null,
      };
    }
    case "linux":
      return {
        gpus: await linuxCards(signal).catch(() => null),
        power: await linuxPower(signal).catch(() => null),
      };
    default:
      return { gpus: null, power: null };
  }
}
