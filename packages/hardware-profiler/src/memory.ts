import { freemem, totalmem } from "node:os";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
function field(text: string, pattern: RegExp, unit: number) {
  const n = Number(text.match(pattern)?.[1]) * unit;
  return valid(n) ? n : null;
}
export function assessHostMemory(
  platform: string,
  total: number,
  reported: number,
  raw = "",
  level = "",
  limit?: number,
) {
  if (!valid(total) || !valid(reported) || reported > total)
    throw new RangeError("Invalid physical memory sample");
  let free = reported,
    source = "os.freemem",
    reclaimable: number | null = null,
    swapUsed: number | null = null;
  let pressure = "unknown";
  if (platform === "darwin") {
    const page = field(raw, /page size of (\d+) bytes/, 1);
    pressure =
      level === "1"
        ? "normal"
        : level === "2"
          ? "warning"
          : level === "4"
            ? "critical"
            : "unknown";
    if (pressure === "critical") free = 0;
    if (page === 4096 || page === 16384) {
      const inactive = field(raw, /^Pages inactive:\s*(\d+)\.$/m, page);
      const file = field(raw, /^File-backed pages:\s*(\d+)\.$/m, page);
      const unused = field(raw, /^Pages free:\s*(\d+)\.$/m, page);
      // Policy estimate, not an OS guarantee. These categories overlap.
      // Never add speculative, purgeable, compressed or GPU bytes.
      if (
        pressure === "normal" &&
        inactive !== null &&
        file !== null &&
        unused !== null &&
        unused <= total &&
        inactive <= total - unused &&
        file <= total - unused
      ) {
        const base = Math.min(reported, unused);
        reclaimable = Math.floor(Math.min(inactive / 2, file / 2, total / 4));
        free = base + reclaimable;
        source = "vm_stat + sysctl";
      }
    }
  } else if (platform === "linux") {
    const available = field(raw, /^MemAvailable:\s*(\d+) kB$/m, 1024);
    const swap = field(raw, /^SwapTotal:\s*(\d+) kB$/m, 1024);
    const remaining = field(raw, /^SwapFree:\s*(\d+) kB$/m, 1024);
    if (swap !== null && remaining !== null && remaining <= swap)
      swapUsed = swap - remaining;
    if (available !== null && available <= total) {
      free = available;
      source = "MemAvailable";
    }
  }
  if (limit !== undefined && valid(limit) && limit < free) {
    free = limit;
    source += " (process limit)";
  }
  return {
    total,
    free,
    reported,
    source,
    pressure,
    reclaimable,
    swapUsed,
    sampledAt: Date.now(),
  };
}
let recent: ReturnType<typeof assessHostMemory> | undefined;
// Synchronous mode badges only. Admission always takes a fresh sample.
export function displayMemory() {
  if (recent && Date.now() - recent.sampledAt < 5000) return recent;
  return { total: totalmem(), free: freemem() };
}
export async function sampleMemory() {
  const probe = async (file: string, args: string[]) =>
    execute(file, args, {
      cwd: "/",
      env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
      timeout: 1500,
      maxBuffer: 16384,
    })
      .then((r) => r.stdout.trim())
      .catch(() => "");
  const [raw, level] =
    process.platform === "darwin"
      ? await Promise.all([
          probe("/usr/bin/vm_stat", []),
          probe("/usr/sbin/sysctl", [
            "-n",
            "kern.memorystatus_vm_pressure_level",
          ]),
        ])
      : [
          process.platform === "linux"
            ? await readFile("/proc/meminfo", "utf8").catch(() => "")
            : "",
          "",
        ];
  const limit =
    process.platform === "linux" ? process.availableMemory?.() : undefined;
  recent = assessHostMemory(
    process.platform,
    totalmem(),
    freemem(),
    raw,
    level,
    limit,
  );
  return recent;
}
