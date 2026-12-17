import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { isWithin } from "../context/staticScanner.js";
import { atomicWriteFileSync } from "../utils/atomicFile.js";
import { contextError } from "../context/staticScanner.js";

export function checkNativeParent(path, workspace) {
  if (!workspace) return;
  let directory = dirname(path);
  while (isWithin(workspace, directory)) {
    try {
      if (!isWithin(workspace, realpathSync(directory))) throw contextError(403, "context_path_forbidden");
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (directory === workspace) break;
    directory = dirname(directory);
  }
  throw contextError(403, "context_path_forbidden");
}

export function readNativeFile(path) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw contextError(403, "invalid_native_config_path");
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeNativeFile(path, previous, next) {
  if (readNativeFile(path) !== previous) throw contextError(409, "extensions_conflict");
  if (previous === next) return;
  if (previous != null) atomicWriteFileSync(`${path}.bak`, previous, { mode: 0o600 });
  atomicWriteFileSync(path, next, { ensureDir: true, mode: 0o600 });
}

export function readNativeJson(path) {
  const raw = readNativeFile(path);
  const json = raw == null ? {} : JSON.parse(raw);
  if (!json || typeof json !== "object" || Array.isArray(json)) throw contextError(400, "invalid_native_config");
  return { raw, json };
}

export function makeJsonMcpAdapter(name, configPath) {
  function list(scope, paths) {
    const path = configPath(scope, paths);
    if (!path) return [];
    checkNativeParent(path, scope === "project" ? paths.workspace : "");
    const { json } = readNativeJson(path);
    return Object.entries(json.mcpServers || {}).filter(([, value]) =>
      value && typeof value === "object" && !Array.isArray(value)
    ).map(([name, config]) => ({ name, config }));
  }

  function write(scope, paths, name, config) {
    const path = configPath(scope, paths);
    if (!path) throw contextError(400, "extension_scope_unsupported");
    checkNativeParent(path, scope === "project" ? paths.workspace : "");
    const { raw, json } = readNativeJson(path);
    const current = Object.assign(Object.create(null), json.mcpServers || {});
    if (config == null) {
      if (!Object.hasOwn(current, name)) return;
      delete current[name];
    } else {
      current[name] = config;
    }
    writeNativeFile(path, raw, JSON.stringify({ ...json, mcpServers: current }, null, 2) + "\n");
  }

  return { name, list, write, configPath };
}

export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
