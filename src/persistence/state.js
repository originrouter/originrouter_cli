import { atomicWriteFileSync } from "../utils/atomicFile.js";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { homedir, hostname, platform } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { VERSION } from "../constants.js";
import { migrateLegacyConfig } from "../config/migration.js";
import { activeAccountStateDir } from "./accounts.js";
import { restrictDirectoryToCurrentUserOnce } from "../utils/windowsAcl.js";

export function getStateDir() {
  return process.env.ORIGINROUTER_HOME || join(homedir(), ".originrouter");
}

export function ensureStateDir() {
  const root = getStateDir();
  const created = mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "logs"), { recursive: true, mode: 0o700 });
  // fs mode bits do nothing on Windows, so the state directory is hardened
  // through its ACL instead. Idempotent and best-effort: a directory that
  // refuses ACL edits (network home, restricted volume) must stay usable.
  // Memoized per directory per process so hot-path config/state reads and
  // WebSocket heartbeats never synchronously block the event loop on icacls.
  if (platform() === "win32") {
    const applied = restrictDirectoryToCurrentUserOnce(root, {
      force: created !== undefined,
    });
    if (!applied.ok && !warnedAboutStateDirAcl.has(root)) {
      warnedAboutStateDirAcl.add(root);
      const detail = applied.errorCode
        ? `${applied.reason}, ${applied.errorCode}`
        : Number.isInteger(applied.status)
          ? `${applied.reason}, exit ${applied.status}`
          : applied.reason;
      process.stderr.write(
        `Warning: could not restrict permissions on ${root} (${detail}). `
        + "Credentials and device keys stored there may be readable by other "
        + "accounts on this machine.\n",
      );
    }
  }
  return root;
}

// One warning per state directory per process; ensureStateDir is called on
// essentially every command path and a repeated warning would bury real output.
const warnedAboutStateDirAcl = new Set();

// Everything readJson serves — daemon.state.json, proxy state, config — is
// regenerable state, so a truncated write (crash mid-write, power loss; the
// rename in atomicWriteJson orders metadata but does not flush data on every
// filesystem) must degrade to "no state" rather than kill the whole command
// with a raw JSON.parse error. The corrupt file is moved aside rather than
// deleted: it stays available for forensics, and quarantining bounds the
// warning to one read instead of one per command.
function quarantineCorruptJson(path) {
  const backup = `${path}.corrupt-${Date.now()}`;
  try { renameSync(path, backup); } catch { /* reading on matters more than keeping it */ }
  process.stderr.write(
    `Warning: ${path} was not valid JSON; moved to ${basename(backup)} and treated as absent.\n`,
  );
  return null;
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return quarantineCorruptJson(path);
  }
}

function atomicWriteJson(path, value, { mode = null } = {}) {
  atomicWriteFileSync(path, JSON.stringify(value, null, 2), { mode });
}

function writeJson(path, value) {
  atomicWriteJson(path, value);
}

function writePrivateJson(path, value) {
  atomicWriteJson(path, value, { mode: 0o600 });
}

export function isStaleDeviceId(id) {
  if (!id) return true;
  if (id === "local-dev" || id.startsWith("local-dev-")) return true;
  return false;
}

function _newInstallDeviceId() {
  return `device-${randomBytes(16).toString("hex")}`;
}

function _deviceCandidateValue({ displayName } = {}) {
  return {
    deviceId: _newInstallDeviceId(),
    host: hostname(),
    displayName: displayName || defaultDeviceDisplayName(),
    platform: platform(),
    createdAt: new Date().toISOString(),
  };
}

export function createDeviceCandidate(stateDir = ensureStateDir(), options = {}) {
  const path = join(stateDir, "device.pending.json");
  if (existsSync(path)) unlinkSync(path);
  const candidate = {
    ..._deviceCandidateValue(options),
    verificationStatus: "invalid",
  };
  writePrivateJson(path, candidate);
  return candidate;
}

export function commitDeviceCandidate(device, stateDir = ensureStateDir()) {
  if (!device?.deviceId || isStaleDeviceId(device.deviceId)) {
    throw new Error("invalid OriginRouter device candidate");
  }
  const pendingPath = join(stateDir, "device.pending.json");
  const pending = readJson(pendingPath);
  if (pending?.verificationStatus !== "invalid"
      || pending?.deviceId !== device.deviceId) {
    throw new Error("pending OriginRouter device does not match");
  }
  const verified = { ...device, verificationStatus: "verified" };
  writePrivateJson(join(stateDir, "device.json"), verified);
  unlinkSync(pendingPath);
  return verified;
}

export function discardDeviceCandidate(stateDir = ensureStateDir()) {
  const path = join(stateDir, "device.pending.json");
  if (existsSync(path)) unlinkSync(path);
}

export function invalidateDevice(stateDir = ensureStateDir()) {
  for (const name of ["device.json", "device.pending.json"]) {
    const path = join(stateDir, name);
    if (existsSync(path)) unlinkSync(path);
  }
}

export function readDevice() {
  const path = join(ensureStateDir(), "device.json");
  const existing = readJson(path);
  if (!existing?.deviceId) return existing;
  if (existing.displayNameSynced === true && typeof existing.displayName === "string"
      && existing.displayName.trim() && existing.displayName !== existing.deviceId) return existing;
  const rawDisplayName = String(existing.displayName || "").trim();
  const legacyHost = normalizedDeviceName(existing.host);
  const legacyAutomaticName = !rawDisplayName
    || rawDisplayName === "OriginRouter CLI"
    // An id cached as the name is a placeholder, not a name: a daemon that
    // once synchronized before any real name existed would otherwise
    // propose its own id forever.
    || rawDisplayName === existing.deviceId
    || (/^[^@]+@.+$/.test(rawDisplayName)
      && (!legacyHost || rawDisplayName.endsWith(`@${legacyHost}`)
        || isIP(rawDisplayName.slice(rawDisplayName.lastIndexOf("@") + 1))));
  const nextDisplayName = legacyAutomaticName
    ? defaultDeviceDisplayName()
    : cliDeviceDisplayName(rawDisplayName);
  if (nextDisplayName !== existing.displayName) {
    const migrated = { ...existing, displayName: nextDisplayName };
    writePrivateJson(path, migrated);
    return migrated;
  }
  return existing;
}

function normalizedDeviceName(value) {
  const normalized = String(value || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.local$/i, "");
  if (!normalized || ["localhost", "localhost.localdomain", "unknown"]
    .includes(normalized.toLowerCase()) || isIP(normalized)) return "";
  return normalized;
}

function commandValue(runCommand, command, args) {
  try {
    return normalizedDeviceName(runCommand(command, args));
  } catch {
    return "";
  }
}

function linuxPrettyHostname(readText) {
  try {
    const content = String(readText("/etc/machine-info") || "");
    const match = content.match(/^PRETTY_HOSTNAME=(.*)$/m);
    if (!match) return "";
    const raw = match[1].trim();
    const unquoted = raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1).replace(/\\([\\"$`])/g, "$1")
      : raw;
    return normalizedDeviceName(unquoted);
  } catch {
    return "";
  }
}

export function cliDeviceDisplayName(value) {
  const base = normalizedDeviceName(value) || "OriginRouter device";
  if (/·\s*CLI$/i.test(base)) return base;
  const maxBaseLength = 191 - " · CLI".length;
  const truncated = base.length <= maxBaseLength
    ? base
    : base.slice(0, maxBaseLength).trimEnd();
  return `${truncated} · CLI`;
}

let cachedDefaultDeviceDisplayName = null;

export function defaultDeviceDisplayName(options = {}) {
  const useCache = ["platformName", "hostnameValue", "env", "readText", "runCommand"]
    .every((key) => options[key] === undefined);
  if (useCache && cachedDefaultDeviceDisplayName !== null) return cachedDefaultDeviceDisplayName;
  const {
    platformName = platform(),
    hostnameValue = hostname(),
    env = process.env,
    readText = (path) => readFileSync(path, "utf8"),
    runCommand = (command, args) => execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    }),
  } = options;
  const host = normalizedDeviceName(hostnameValue);
  let base = "";
  if (platformName === "darwin") {
    base = commandValue(runCommand, "scutil", ["--get", "ComputerName"])
      || commandValue(runCommand, "scutil", ["--get", "LocalHostName"])
      || host;
  } else if (platformName === "win32") {
    base = normalizedDeviceName(env.COMPUTERNAME) || host;
  } else if (platformName === "linux") {
    base = linuxPrettyHostname(readText)
      || commandValue(runCommand, "hostnamectl", ["--static"])
      || host;
  } else {
    base = host;
  }
  const name = cliDeviceDisplayName(base);
  if (useCache) cachedDefaultDeviceDisplayName = name;
  return name;
}

export function updateDeviceDisplayName(
  displayName,
  stateDir = ensureStateDir(),
) {
  const path = join(stateDir, "device.json");
  const existing = readJson(path);
  if (!existing?.deviceId) return null;
  const updated = { ...existing, displayName: cliDeviceDisplayName(displayName) };
  writePrivateJson(path, updated);
  return updated;
}

// The account registry is authoritative for a synchronized name. Preserve it
// exactly, including names that intentionally do not carry a CLI suffix.
export function setSynchronizedDeviceDisplayName(displayName, stateDir = ensureStateDir(), accountScope = null) {
  const path = join(stateDir, "device.json");
  const existing = readJson(path);
  const name = String(displayName || "").trim();
  if (!existing?.deviceId || !name) return null;
  const updated = { ...existing, displayName: name, displayNameSynced: true, displayNameAccountScope: accountScope };
  writePrivateJson(path, updated);
  return updated;
}

// Device identity is installation/config identity, never a hardware
// fingerprint. Generate once with a CSPRNG and persist it across logins.
export function ensureDevice(defaultDeviceId) {
  const path = join(ensureStateDir(), "device.json");
  const existing = readDevice();
  if (existing?.deviceId && !isStaleDeviceId(existing.deviceId)) {
    if (typeof existing.displayName === "string" && existing.displayName.trim()) {
      return existing;
    }
    const migrated = {
      ...existing,
      displayName: defaultDeviceDisplayName(),
    };
    writePrivateJson(path, migrated);
    return migrated;
  }
  if (existing) {
    // Stale device.json — drop it before regenerating.
    try { unlinkSync(path); }
    catch { /* ignore: missing or permission denied */ }
  }

  const device = {
    ..._deviceCandidateValue(),
    deviceId: defaultDeviceId && !isStaleDeviceId(defaultDeviceId)
      ? defaultDeviceId
      : _newInstallDeviceId(),
  };
  writePrivateJson(path, device);
  return device;
}

export function writeDaemonState(state, stateDir = ensureStateDir()) {
  writeJson(join(stateDir, "daemon.state.json"), {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    ...state,
  });
}

export function readDaemonState(stateDir = ensureStateDir()) {
  return readJson(join(stateDir, "daemon.state.json")) || null;
}

export function readLocalApiConfig() {
  return readJson(join(ensureStateDir(), "local-api.json")) || {};
}

export function writeLocalApiConfig(config) {
  const next = {
    ...readLocalApiConfig(),
    ...config,
  };
  writePrivateJson(join(ensureStateDir(), "local-api.json"), {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    ...next,
  });
  return next;
}

function proxyStatePath(stateKey = "proxy", stateDir = ensureStateDir()) {
  const safeKey = String(stateKey || "proxy").replace(/[^a-z0-9_-]/gi, "-");
  return join(stateDir, `${safeKey}.state.json`);
}

export function writeProxyState(state, stateKey = "proxy", stateDir = ensureStateDir()) {
  writeJson(proxyStatePath(stateKey, stateDir), {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    ...state,
  });
}

export function readProxyState(stateKey = "proxy", stateDir = ensureStateDir()) {
  return readJson(proxyStatePath(stateKey, stateDir)) || null;
}

export function clearProxyState(stateKey = "proxy", stateDir = ensureStateDir()) {
  // Removes the proxy.state.json file if present. Used by `proxy stop` and
  // by the manager when a started process is found to be already dead.
  const path = proxyStatePath(stateKey, stateDir);
  if (existsSync(path)) {
    try { unlinkSync(path); } catch {}
  }
}

export function readConfig() {
  const stateDir = ensureStateDir();
  const scopedStateDir = activeAccountStateDir(stateDir);
  const raw = readJson(join(scopedStateDir, "config.json")) || {};
  const migrated = migrateLegacyConfig(raw);
  // Self-healing write-back: first read after Stage 1 lands rewrites the file
  // with `providers.default-claude` + `currentProvider.claude`. migrateLegacyConfig
  // returns the same reference when there's nothing to migrate, so this `!==`
  // check is a strict no-op on subsequent reads.
  if (migrated !== raw) writeConfig(migrated);
  return migrated;
}

export function writeConfig(config) {
  const stateDir = ensureStateDir();
  const scopedStateDir = activeAccountStateDir(stateDir);
  mkdirSync(scopedStateDir, { recursive: true, mode: 0o700 });
  writePrivateJson(join(scopedStateDir, "config.json"), {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    ...config,
    ...(typeof config?.updates?.mode === "string" && config.updates.mode.trim().toLowerCase() === "prompt"
      ? { updates: { ...config.updates, mode: "manual" } } : {}),
  });
}
