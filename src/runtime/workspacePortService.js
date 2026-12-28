import { createHash } from "node:crypto";
import { readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { execCommandFile } from "../utils/spawn.js";

const protectedNames = /^(?:sshd?|systemd|launchd|originrouter|kernel_task|init|powershell|pwsh)$/i;
const portError = (code, message) => Object.assign(new Error(message), { code, statusCode: 400 });
const commandOptions = { timeout: 4500, maxBuffer: 512 * 1024, windowsHide: true };
const remoteIdentity = Symbol("remote workspace process identity");

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function loopbackAccessible(address) {
  return ["*", "0.0.0.0", "127.0.0.1"].includes(address);
}

export function parseWorkspaceListeners(text, style) {
  const rows = [];
  let current = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (style === "lsof") {
      if (line.startsWith("p")) current = { pid: Number(line.slice(1)) };
      if (line.startsWith("c")) current.command = line.slice(1).trim();
      if (line.startsWith("u")) current.uid = Number(line.slice(1));
      if (!line.startsWith("n")) continue;
      const match = line.slice(1).match(/^(.*):(\d+)$/);
      if (match) rows.push({ ...current, address: match[1], port: Number(match[2]) });
    } else if (style === "ss") {
      const match = line.match(/^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+users:\(\("([^"]+)",pid=(\d+)/);
      if (match) rows.push({ address: match[1], port: Number(match[2]), command: match[3], pid: Number(match[4]) });
    } else {
      const fields = line.trim().split(/\s+/);
      if (fields[0] !== "TCP" || !/^LISTENING$/i.test(fields[3])) continue;
      const match = fields[1]?.match(/^(.*):(\d+)$/);
      if (match) rows.push({ address: match[1], port: Number(match[2]), pid: Number(fields[4]) });
    }
  }
  return rows.filter((row) => Number.isSafeInteger(row.pid) && row.pid > 1 && validPort(row.port));
}

function inWorkspace(cwd, root) {
  if (!cwd || !root) return false;
  const rel = relative(root, cwd);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\");
}

function remoteUnder(cwd, root) {
  return Boolean(cwd && root && root !== "/" && (cwd === root || cwd.startsWith(root.replace(/\/$/, "") + "/")));
}

function portToken(row, scope) {
  return createHash("sha256").update(JSON.stringify([scope, row.pid, row.started, row.command, row.port, row.address])).digest("hex");
}

async function run(program, args) {
  try { return (await execCommandFile(program, args, commandOptions)).stdout; }
  catch (error) { return typeof error.stdout === "string" ? error.stdout : ""; }
}

async function unixProcess(pid, platform) {
  const ps = (await run("ps", ["-p", String(pid), "-o", "uid=", "-o", "lstart=", "-o", "comm="])).trim();
  const match = ps.match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/);
  if (!match) return null;
  const cwd = platform === "linux"
    ? await readlink(`/proc/${pid}/cwd`).catch(() => "")
    : (await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]))
        .split("\n").find((line) => line.startsWith("n"))?.slice(1);
  return { uid: Number(match[1]), started: match[2], command: match[3].split("/").at(-1), cwd };
}

async function windowsProcesses() {
  const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate | ConvertTo-Json -Compress";
  try {
    const raw = JSON.parse(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]));
    return new Map([raw].flat().map((row) => [row.ProcessId, {
      parent: row.ParentProcessId, started: row.CreationDate,
      command: String(row.Name || "").replace(/\.exe$/i, ""),
    }]));
  } catch { return new Map(); }
}

function processWorkspace(pid, processes, owners) {
  const visited = new Set();
  while (pid > 1 && !visited.has(pid)) {
    const owner = owners.get(pid);
    if (owner) return owner;
    visited.add(pid);
    pid = processes.get(pid)?.parent;
  }
  return null;
}

async function unixParents() {
  const rows = (await run("ps", ["-axo", "pid=,ppid="])).trim().split("\n");
  return new Map(rows.map((row) => {
    const [pid, parent] = row.trim().split(/\s+/).map(Number);
    return [pid, { parent }];
  }));
}

const remoteListCommand = [
  "if command -v lsof >/dev/null 2>&1; then",
  "printf 'lsof\\n'; lsof -nP -iTCP -sTCP:LISTEN -Fpcun 2>/dev/null || :;",
  "elif command -v ss >/dev/null 2>&1; then",
  "printf 'ss\\n'; ss -H -ltnp 2>/dev/null || :; fi",
].join(" ");

function remoteIdentityCommand(pid) {
  return `p=${pid}; ps -p "$p" -o uid= -o lstart= -o comm=; if [ -e "/proc/$p/cwd" ]; then readlink "/proc/$p/cwd"; else lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; fi; id -u`;
}

export class WorkspacePortService {
  constructor({ workspaces, sessions, remote, platform = process.platform, kill = process.kill } = {}) {
    Object.assign(this, { workspaces, sessions, remote, platform, kill });
  }

  async localRows({ workspace_id: workspaceId, workspace_path: workspacePath } = {}) {
    const roots = (await this.workspaces()).filter((item) =>
      item.trusted && (workspaceId ? item.workspace_id === workspaceId :
        !workspacePath || item.canonical_path === workspacePath));

    const home = homedir();
    const excludedRoots = new Set([
      "/",
      process.env.USERPROFILE,
      home,
      await realpath(home).catch(() => ""),
    ].filter(Boolean));
    const workspaces = (await Promise.all(roots.map(async (item) => ({
      ...item, root: await realpath(item.canonical_path).catch(() => ""),
    })))).filter((item) => item.root && !excludedRoots.has(item.root));
    if (!workspaces.length) return [];
    const platform = this.platform;
    let listeners;
    if (platform === "darwin") {
      listeners = parseWorkspaceListeners(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcun"]), "lsof");
    } else if (platform === "linux") {
      listeners = parseWorkspaceListeners(await run("ss", ["-H", "-ltnp"]), "ss");
    } else if (platform === "win32") {
      listeners = parseWorkspaceListeners(await run("netstat.exe", ["-ano", "-p", "tcp"]), "netstat");
    } else {
      return [];
    }
    const pids = [...new Set(listeners.map((row) => row.pid))].slice(0, 256);
    const windows = platform === "win32" ? await windowsProcesses() : null;
    const owners = new Map((await this.sessions()).filter((session) => session.attached && session.pid)
      .flatMap((session) => {
        const workspace = workspaces.find((item) => item.workspace_id === session.workspace_id);
        return workspace ? [[session.pid, workspace]] : [];
      }));
    const processes = windows || (owners.size ? await unixParents() : new Map());
    const identities = new Map();
    for (let index = 0; index < pids.length; index += 12) {
      await Promise.all(pids.slice(index, index + 12).map(async (pid) => {
        if (pid === process.pid || pid === process.ppid) return;
        const item = windows ? windows.get(pid) : await unixProcess(pid, platform);
        if (!item?.started || protectedNames.test(item.command) ||
            (!windows && item.uid !== process.getuid())) return;
        const workspace = workspaces.find((candidate) => inWorkspace(item.cwd, candidate.root)) ||
          processWorkspace(pid, processes, owners);
        if (workspace) identities.set(pid, { ...item, workspace });
      }));
    }
    return listeners.flatMap((listener) => {
      const identity = identities.get(listener.pid);
      if (!identity) return [];
      const row = { ...listener, ...identity, workspace_id: identity.workspace.workspace_id };
      return [{
        pid: row.pid, port: row.port, address: row.address, command: row.command,
        workspace_id: row.workspace_id, workspace_name: identity.workspace.display_name,
        loopback: loopbackAccessible(row.address), token: portToken(row, row.workspace_id),
      }];
    });
  }

  async remoteSession(handle) {
    const account = this.remote.store.dir();
    const manager = this.remote.manager;
    const reported = manager.managementSessions(account).find((session) => session.handle === handle && session.connected && !session.outcomeUnknown);
    if (!reported || !reported.cwd || ["/", ".", "~"].includes(reported.cwd)) {
      throw portError("workspace_ports_unavailable", "The SSH workspace is unavailable.");
    }
    return { account, manager, ...reported };
  }

  async remoteRows(handle) {
    const session = await this.remoteSession(handle);
    const result = await session.manager.run(session.agentSessionId, session.handle, remoteListCommand, {
      timeoutMs: 5000, maxOutputBytes: 512 * 1024,
    });
    const [style, ...lines] = String(result.stdout || "").split("\n");
    if (!["lsof", "ss"].includes(style)) return [];
    const listeners = parseWorkspaceListeners(lines.join("\n"), style).slice(0, 64);
    const out = [];
    const known = new Map();
    for (const row of listeners) {
      let identity = known.get(row.pid);
      if (identity === undefined) {
        const answer = await session.manager.run(session.agentSessionId, handle, remoteIdentityCommand(row.pid), {
          timeoutMs: 3000, maxOutputBytes: 8192,
        });
        const signature = String(answer.stdout || "").replace(/\n+$/, "");
        const [ps, cwd, owner] = signature.split("\n");
        const match = ps?.trim().match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/);
        const command = match?.[3]?.split("/").at(-1);
        identity = match && owner?.trim() === match[1] && !protectedNames.test(command) && remoteUnder(cwd, session.cwd)
          ? { started: match[2], command, signature } : null;
        known.set(row.pid, identity);
      }
      if (!identity) continue;
      const token = portToken({ ...row, ...identity }, handle);
      const forward = session.manager.workspacePortForwards(handle).find((item) => item.token === token);
      out.push({ ...row, command: identity.command, workspace_name: session.cwd, ssh_handle: handle,
        loopback: loopbackAccessible(row.address), token, ...forward, [remoteIdentity]: identity.signature });
    }
    return out;
  }

  async list(input = {}) {
    const ports = input.ssh_handle
      ? await this.remoteRows(String(input.ssh_handle))
      : await this.localRows(input);
    return { ports, supported: ["darwin", "linux", "win32"].includes(this.platform) };
  }

  async resolve(input) {
    const token = typeof input.token === "string" ? input.token : "";
    const { ports } = await this.list(input);
    const port = ports.find((row) => row.token === token);
    if (!port) throw portError("workspace_port_changed", "This listener has changed. Refresh the workspace ports.");
    return port;
  }

  async stop(input) {
    const port = await this.resolve(input);
    if (!port.ssh_handle) {
      this.kill(port.pid, "SIGTERM");
      return { stopped: true };
    }
    const session = await this.remoteSession(port.ssh_handle);
    const expected = `'${port[remoteIdentity].replaceAll("'", "'\\''")}'`;
    const command = `[ "$(${remoteIdentityCommand(port.pid)})" = ${expected} ] && kill -TERM ${port.pid}`;
    const result = await session.manager.run(session.agentSessionId, session.handle, command, { timeoutMs: 3000 });
    const stopped = result.exitCode === 0;
    if (stopped && port.tunnel_id) session.manager.closeWorkspacePortForward(session.handle, port.tunnel_id);
    return { stopped };
  }

  async forward(input) {
    if (!input.ssh_handle) throw portError("workspace_forward_requires_ssh", "Select a connected SSH workspace.");
    const port = await this.resolve(input);
    if (!port.loopback) throw portError("workspace_port_unreachable", "The SSH listener is not reachable from loopback.");
    const session = await this.remoteSession(port.ssh_handle);
    return session.manager.forwardWorkspacePort(session.agentSessionId, session.handle, port.port, port.token);
  }

  async disconnect(input) {
    const session = await this.remoteSession(input.ssh_handle);
    return { stopped: session.manager.closeWorkspacePortForward(session.handle, input.tunnel_id) };
  }
}
