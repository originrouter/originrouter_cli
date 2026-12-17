import { atomicWriteFileSync } from "../utils/atomicFile.js";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const STATE_FILENAME = "update-state.json";
const LOCK_FILENAME = "update.lock";
const RECLAIM_LOCK_FILENAME = "update.lock.reclaim";
const LOCK_STALE_MS = 15 * 60_000;
const LOCK_INIT_GRACE_MS = 2_000;
const RECLAIM_STALE_MS = 10_000;

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function fileMtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function atomicWriteJson(path, value) {
  atomicWriteFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

export function updateStatePath(stateDir) {
  return join(stateDir, STATE_FILENAME);
}

export function updateLockPath(stateDir) {
  return join(stateDir, LOCK_FILENAME);
}

export function readUpdateState(stateDir) {
  const value = readJson(updateStatePath(stateDir));
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function writeUpdateState(stateDir, patch) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const next = {
    ...readUpdateState(stateDir),
    ...patch,
  };
  atomicWriteJson(updateStatePath(stateDir), next);
  return next;
}

export function dismissUpdateVersion(stateDir, version) {
  return writeUpdateState(stateDir, { dismissed_version: String(version || "") || null });
}

function processStatus(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "invalid";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (error?.code === "EPERM") return "alive";
    if (error?.code === "ESRCH") return "dead";
    return "unknown";
  }
}

export function isUpdateOperationRunning(operation, now = Date.now()) {
  if (operation?.state !== "running") return false;
  if (operation.restart_requested_at && now - Date.parse(operation.restart_requested_at) < 120_000) return true;
  if (operation.pid != null) return ["alive", "unknown"].includes(processStatus(operation.pid));
  return now - Date.parse(operation.started_at ?? "") < 5_000;
}

export function completeUpdateOperation(stateDir, id, state, message = null) {
  const operation = readUpdateState(stateDir).last_operation;
  if (operation?.id !== id || operation.state !== "running") return false;
  writeUpdateState(stateDir, {
    last_operation: { ...operation, state, message, completed_at: new Date().toISOString() },
  });
  return true;
}

function lockIsStale(value, nowMs, staleMs, { fileAgeMs = null } = {}) {
  if (!value || typeof value !== "object") {
    // A brand-new lock file may briefly be 0 bytes between open("wx") and
    // writeSync. Wait past the init grace window before treating it as corrupt.
    if (Number.isFinite(fileAgeMs) && fileAgeMs < LOCK_INIT_GRACE_MS) return false;
    return true;
  }
  const ownerStatus = processStatus(Number(value.pid));
  const installerStatus = processStatus(Number(value.installer_pid));
  if (ownerStatus === "alive" || installerStatus === "alive") return false;
  if (ownerStatus === "dead" && ["dead", "invalid"].includes(installerStatus)) return true;
  const createdAt = Date.parse(value.created_at || "");
  return !Number.isFinite(createdAt) || nowMs - createdAt > staleMs;
}

export function readUpdateLock(stateDir) {
  const value = readJson(updateLockPath(stateDir));
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function isUpdateLockActive(stateDir, {
  now = new Date(),
  staleMs = LOCK_STALE_MS,
} = {}) {
  const path = updateLockPath(stateDir);
  if (!existsSync(path)) return false;
  const existing = readJson(path);
  const mtimeMs = fileMtimeMs(path);
  const fileAgeMs = Number.isFinite(mtimeMs) ? Math.max(0, Date.now() - mtimeMs) : null;
  return !lockIsStale(existing, now.getTime(), staleMs, { fileAgeMs });
}

function acquireReclaimGuard(reclaimPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = openSync(reclaimPath, "wx", 0o600);
      writeSync(fd, `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`);
      closeSync(fd);
      return {
        release() {
          try { unlinkSync(reclaimPath); } catch {}
        },
      };
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
      if (error?.code !== "EEXIST") return null;
      const existing = readJson(reclaimPath);
      const mtimeMs = fileMtimeMs(reclaimPath);
      const ageMs = Number.isFinite(mtimeMs) ? Math.max(0, Date.now() - mtimeMs) : null;
      const ownerStatus = processStatus(Number(existing?.pid));
      const stale = ownerStatus === "dead"
        || (ownerStatus === "invalid" && (!Number.isFinite(ageMs) || ageMs >= LOCK_INIT_GRACE_MS))
        || (Number.isFinite(ageMs) && ageMs > RECLAIM_STALE_MS);
      if (attempt === 0 && stale) {
        try { unlinkSync(reclaimPath); } catch {}
        continue;
      }
      return null;
    }
  }
  return null;
}

function createLockHandle(path, token, payload) {
  const update = (patch = {}) => {
    try {
      const current = readJson(path);
      if (current?.token !== token) return false;
      Object.assign(payload, patch, { updated_at: new Date().toISOString() });
      atomicWriteJson(path, payload);
      return true;
    } catch {
      return false;
    }
  };
  return {
    path,
    token,
    update,
    setInstallerPid(pid) {
      return update({
        installer_pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      });
    },
    setPhase(phase) {
      return update({ phase: String(phase || "") || null });
    },
    release() {
      try {
        const current = readJson(path);
        if (current?.token === token && existsSync(path)) unlinkSync(path);
      } catch {}
    },
  };
}

function makeLockedError(existing) {
  const lockError = new Error("Another OriginRouter update is already running.");
  lockError.code = "UPDATE_LOCKED";
  lockError.lock = existing && typeof existing === "object" ? existing : null;
  return lockError;
}

export function acquireUpdateLock(stateDir, {
  now = new Date(),
  staleMs = LOCK_STALE_MS,
  targetVersion = null,
  phase = "initializing",
} = {}) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = updateLockPath(stateDir);
  const reclaimPath = join(stateDir, RECLAIM_LOCK_FILENAME);
  const token = randomBytes(16).toString("hex");
  const payload = {
    pid: process.pid,
    token,
    created_at: now.toISOString(),
    ...(targetVersion ? { target_version: String(targetVersion) } : {}),
    ...(phase ? { phase: String(phase) } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${JSON.stringify(payload)}\n`);
      closeSync(fd);
      return createLockHandle(path, token, payload);
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
      if (error?.code !== "EEXIST") throw error;

      const existing = readJson(path);
      const mtimeMs = fileMtimeMs(path);
      const fileAgeMs = Number.isFinite(mtimeMs) ? Math.max(0, Date.now() - mtimeMs) : null;
      if (attempt === 0 && lockIsStale(existing, now.getTime(), staleMs, { fileAgeMs })) {
        // Serialize stale-lock reclamation so two contenders cannot both unlink
        // the lock file and let the second delete the first contender's new lock.
        const guard = acquireReclaimGuard(reclaimPath);
        if (guard) {
          try {
            const current = readJson(path);
            const currentMtimeMs = fileMtimeMs(path);
            const currentAgeMs = Number.isFinite(currentMtimeMs)
              ? Math.max(0, Date.now() - currentMtimeMs) : null;
            const sameStaleLock = existing?.token
              ? current?.token === existing.token
              : current === null && currentMtimeMs === mtimeMs;
            if (sameStaleLock && lockIsStale(current, now.getTime(), staleMs, { fileAgeMs: currentAgeMs })) {
              try { unlinkSync(path); } catch {}
              let reclaimedFd;
              try {
                reclaimedFd = openSync(path, "wx", 0o600);
                writeSync(reclaimedFd, `${JSON.stringify(payload)}\n`);
                closeSync(reclaimedFd);
                return createLockHandle(path, token, payload);
              } catch (reclaimError) {
                if (reclaimedFd !== undefined) {
                  try { closeSync(reclaimedFd); } catch {}
                }
                if (reclaimError?.code !== "EEXIST") throw reclaimError;
              }
            }
          } finally {
            guard.release();
          }
          continue;
        }
        // Another process is actively reclaiming the lock right now; re-read
        // and report accurate contention rather than deleting its new lock.
        throw makeLockedError(readJson(path));
      }
      throw makeLockedError(existing);
    }
  }
  throw new Error("Could not acquire the OriginRouter update lock.");
}
