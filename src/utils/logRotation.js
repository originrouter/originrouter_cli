import { randomBytes } from "node:crypto";
import { copyFileSync, fstatSync, ftruncateSync, statSync, unlinkSync } from "node:fs";
import { renameSyncWithWindowsRetry } from "./atomicFile.js";

const MAX_LOG_BYTES = 10 * 1024 * 1024;

export function rotateLogFileIfNeeded(logPath, { maxBytes = MAX_LOG_BYTES, openFd } = {}) {
  const backupPath = logPath + ".1";
  try {
    const log = statSync(logPath);
    if (log.size < maxBytes) return { rotated: false };
    const output = process.platform !== "win32" && openFd !== undefined ? fstatSync(openFd) : null;
    if (output?.dev === log.dev && output.ino === log.ino) {
      // launchd and systemd open the log before entering the daemon. Keep
      // that descriptor attached to the current log on automatic restarts.
      const temporary = backupPath + "." + randomBytes(8).toString("hex") + ".tmp";
      try {
        copyFileSync(logPath, temporary);
        renameSyncWithWindowsRetry(temporary, backupPath);
        ftruncateSync(openFd, 0);
      } finally {
        try { unlinkSync(temporary); } catch {}
      }
    } else {
      renameSyncWithWindowsRetry(logPath, backupPath);
    }
    return { rotated: true, backupPath };
  } catch (error) {
    if (error.code === "ENOENT") return { rotated: false };
    return { rotated: false, error };
  }
}
