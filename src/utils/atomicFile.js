import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname } from "node:path";

const WINDOWS_RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_RETRY_DELAYS_MS = [10, 25, 50];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameSyncWithWindowsRetry(source, target, {
  currentPlatform = platform(),
  rename = renameSync,
  delaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleep = sleepSync,
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return rename(source, target);
    } catch (error) {
      if (currentPlatform !== "win32" || !WINDOWS_RETRYABLE_CODES.has(error?.code)
          || attempt >= delaysMs.length) throw error;
      sleep(delaysMs[attempt]);
    }
  }
}

export function atomicWriteFileSync(targetPath, content, {
  mode = null,
  encoding = "utf8",
  ensureDir = false,
  currentPlatform = platform(),
  ...retryOptions
} = {}) {
  if (ensureDir) mkdirSync(dirname(targetPath), { recursive: true });
  const temporary = targetPath + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    writeFileSync(temporary, content, { encoding, ...(mode == null ? {} : { mode }), flag: "wx" });
    if (mode != null && currentPlatform !== "win32") chmodSync(temporary, mode);
    renameSyncWithWindowsRetry(temporary, targetPath, { ...retryOptions, currentPlatform });
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
}
