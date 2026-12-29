import {
  mkdir,
  open,
  lstat,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import {
  parseCheckpoint,
  type OnboardingState,
  type SetupStore,
} from "./onboarding.js";

const limit = 64 * 1024;
const owned = new Set<string>();
export class SetupBusy extends Error {}

function alive(pid: number) {
  try {
    process.kill(pid, 0); // Existence check only.
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function setupStore(directory: string): SetupStore {
  if (
    !isAbsolute(directory) ||
    directory.startsWith("\\\\") ||
    directory.startsWith("//")
  )
    throw new Error("Expected a local setup directory");
  const path = join(directory, "checkpoint.json");
  async function checkDirectory() {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Invalid setup directory");
  }
  async function read() {
    try {
      await checkDirectory();
      const info = await lstat(path);
      if (!info.isFile() || info.size > limit)
        throw new Error("Invalid setup file");
      const file = await open(path, "r");
      try {
        const data = Buffer.alloc(limit + 1);
        const { bytesRead } = await file.read(data);
        if (bytesRead > limit) throw new Error("Oversized setup file");
        return parseCheckpoint(JSON.parse(data.toString("utf8", 0, bytesRead)));
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Cannot read the setup checkpoint");
    }
  }

  async function save(state: OnboardingState) {
    // Keep volatile probe metadata out of the strict 0.2.1 disk schema.
    const snapshot = parseCheckpoint(state);
    if ("hardware" in snapshot && snapshot.hardware?.details)
      delete snapshot.hardware.details.memory;
    const data = JSON.stringify(snapshot);
    if (Buffer.byteLength(data) > limit)
      throw new Error("Oversized setup file");
    const temp = join(directory, randomUUID() + ".tmp");
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    try {
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  return {
    read,
    async exclusive(work) {
      // Publish our own marker before inspecting peers. Two contenders may
      // both back off. Never steal or unlink another host's marker.
      const marker = join(directory, "writer-" + process.pid);
      if (owned.has(marker)) throw new SetupBusy();
      owned.add(marker);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await checkDirectory();
        await mkdir(marker, { recursive: true, mode: 0o700 });
        try {
          for (const entry of await readdir(directory)) {
            const pid = /^writer-([1-9]\d*)$/.exec(entry)?.[1];
            if (pid && Number(pid) !== process.pid && alive(Number(pid)))
              throw new SetupBusy();
          }
          return await work(save);
        } finally {
          await rmdir(marker);
        }
      } finally {
        owned.delete(marker);
      }
    },
  };
}
