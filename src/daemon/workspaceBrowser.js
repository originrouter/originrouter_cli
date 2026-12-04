import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  assessRegisteredWorkspaceForUnattended,
  requireRemoteWorkspacePathPreflight,
} from "../runtime/unattendedWorkspaceReadiness.js";

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 80;

function safeText(value, maxLength = 4096) {
  return String(value ?? "").trim().slice(0, maxLength);
}

export function expandWorkspaceBrowsePath(value) {
  const text = safeText(value);
  if (!text || text === "~") return homedir();
  // Accept both separators: on Windows `path.sep` is "\\", but users and
  // PowerShell both routinely type "~/dir", which would otherwise be left
  // unexpanded and resolved as a literal "~" directory.
  if (/^~[\\/]/.test(text)) return join(homedir(), text.slice(2));
  return text;
}

export function requireRegisteredOrSafeWorkspacePath(path, { catalog, deviceId }) {
  const registered = catalog?.getRegisteredWorkspaceWithoutFilesystem?.(path, { deviceId });
  if (!registered?.trusted || !assessRegisteredWorkspaceForUnattended(registered, { checkAccess: false }).remote_eligible) {
    requireRemoteWorkspacePathPreflight(path);
  }
  return registered;
}

async function canonicalDirectory(value, checkPath) {
  const absolute = isAbsolute(value) ? value : resolve(value);
  checkPath?.(absolute);
  const canonical = await realpath(absolute);
  if (canonical !== absolute) checkPath?.(canonical);
  const info = await stat(canonical);
  if (!info.isDirectory()) {
    const error = new Error("workspace path is not a directory");
    error.code = "WORKSPACE_NOT_DIRECTORY";
    throw error;
  }
  return canonical;
}

async function resolveBrowseLocation(rawPath, rawQuery, checkPath) {
  const requested = expandWorkspaceBrowsePath(rawPath);
  const query = safeText(rawQuery, 256);
  if (!requested) {
    return { currentPath: await canonicalDirectory(homedir(), checkPath), prefix: query };
  }
  try {
    return { currentPath: await canonicalDirectory(requested, checkPath), prefix: query };
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    let candidate = requested;
    while (true) {
      const parent = dirname(candidate);
      try {
        return {
          currentPath: await canonicalDirectory(parent, checkPath),
          prefix: query || basename(candidate),
        };
      } catch (parentError) {
        if (parentError?.code !== "ENOENT" && parentError?.code !== "ENOTDIR") throw parentError;
        if (parent === candidate) throw error;
        candidate = parent;
      }
    }
  }
}

function publicWorkspace(workspace, readiness) {
  if (!workspace) return null;
  return {
    workspace_id: workspace.workspace_id || "",
    device_id: workspace.device_id || "",
    display_name: workspace.display_name || "",
    path: workspace.canonical_path || "",
    canonical_path: workspace.canonical_path || "",
    repo_root: workspace.repo_root || "",
    trusted: workspace.trusted === true,
    unattended_execution: readiness,
  };
}

export async function browseAgentWorkspaces({
  path = "",
  query = "",
  limit = DEFAULT_LIMIT,
  catalog = null,
  deviceId = "",
  remote = false,
} = {}) {
  const normalizedLimit = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));
  const checkPath = remote ? (candidate) => requireRegisteredOrSafeWorkspacePath(candidate, { catalog, deviceId }) : null;
  const location = await resolveBrowseLocation(path, query, checkPath);
  const workspaceInfo = (canonicalPath) => {
    const exact = catalog?.getRegisteredWorkspaceWithoutFilesystem
      ? catalog.getRegisteredWorkspaceWithoutFilesystem(canonicalPath, { deviceId })
      : catalog?.getWorkspace(canonicalPath, { deviceId });
    // Inherited trust does not establish OS access to a protected child.
    const readiness = assessRegisteredWorkspaceForUnattended({ ...exact, canonical_path: canonicalPath });
    const workspace = exact?.trusted
      ? exact
      : (!remote || readiness.status !== "requires_local_authorization")
        ? catalog?.getTrustedWorkspaceForPath?.(canonicalPath, { deviceId })
        : null;
    return { workspace, readiness };
  };
  const prefix = location.prefix.toLocaleLowerCase();
  const showHidden = prefix.startsWith(".");
  // A directory the process can enter but not list is still a location the
  // reader can pick: the picker descends into it before asking for access,
  // and the trust/authorization flow is what verifies the content. Degrade to
  // an empty page marked with the OS error instead of failing the request,
  // or a protected folder could never be entered, let alone authorized.
  let children;
  let listError = null;
  try {
    children = await readdir(location.currentPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "EACCES" && error?.code !== "EPERM") throw error;
    children = [];
    listError = error.code;
  }
  const entries = [];
  for (const child of children) {
    if (!showHidden && child.name.startsWith(".")) continue;
    if (prefix && !child.name.toLocaleLowerCase().startsWith(prefix)) continue;
    const candidate = join(location.currentPath, child.name);
    try {
      const canonicalPath = await realpath(candidate);
      if (!child.isDirectory()) {
        checkPath?.(canonicalPath);
        const info = await stat(canonicalPath);
        if (!info.isDirectory()) continue;
      }
      const { workspace, readiness } = workspaceInfo(canonicalPath);
      entries.push({
        name: child.name,
        path: canonicalPath,
        trusted: workspace?.trusted === true,
        workspace_id: workspace?.workspace_id || "",
        repo_root: workspace?.repo_root || "",
        unattended_execution: readiness,
      });
    } catch {
      // A single unreadable or disappearing child must not break the page.
    }
  }
  entries.sort((left, right) => left.name.localeCompare(right.name, undefined, {
    numeric: true,
    sensitivity: "base",
  }));
  const current = workspaceInfo(location.currentPath);
  const parent = dirname(location.currentPath);
  const pageEntries = entries.slice(0, normalizedLimit);
  // Bridge control messages are capped at 128 KiB. Very deep paths can make
  // an otherwise small directory page exceed that limit, so trim whole rows
  // rather than truncating paths into unusable values.
  while (
    pageEntries.length > 1
    && Buffer.byteLength(JSON.stringify(pageEntries), "utf8") > 96 * 1024
  ) {
    pageEntries.pop();
  }
  return {
    current_path: location.currentPath,
    parent_path: parent === location.currentPath ? "" : parent,
    query: location.prefix,
    current_workspace: publicWorkspace(current.workspace, current.readiness),
    list_error: listError,
    entries: pageEntries,
    truncated: entries.length > pageEntries.length,
  };
}
