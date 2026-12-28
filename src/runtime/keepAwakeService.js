import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readConfig, writeConfig } from "../persistence/state.js";
import { execCommandFile, spawnCommand } from "../utils/spawn.js";

const modes = new Set(["off", "ac_only", "always"]);
const startupFailureWindowMs = 1000;
const unavailableSpawnCodes = new Set(["ENOENT", "EACCES", "ENOEXEC", "ENOTDIR"]);
const powerSupplies = "/sys/class/power_supply";
const windowsPowerSource = "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus";

async function onAcPower(platform) {
  try {
    if (platform === "darwin") {
      const { stdout } = await execCommandFile("/usr/bin/pmset", ["-g", "batt"], { timeout: 2000 });
      return stdout.includes("'AC Power'");
    }
    if (platform === "win32") {
      const { stdout } = await execCommandFile("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command", windowsPowerSource,
      ], { timeout: 3500, windowsHide: true });
      return stdout.trim() === "Online";
    }
    const supplies = readdirSync(powerSupplies).map((entry) => join(powerSupplies, entry));
    const onlineFiles = supplies.map((path) => join(path, "online")).filter(existsSync);
    if (onlineFiles.length) return onlineFiles.some((path) => readFileSync(path, "utf8").trim() === "1");
    return !supplies.some((path) => readFileSync(join(path, "type"), "utf8").trim() === "Battery");
  } catch {
    return false;
  }
}

function inhibitor(platform, pid) {
  switch (platform) {
    case "darwin": return ["/usr/bin/caffeinate", ["-i", "-w", String(pid)]];
    case "linux": {
      if (!existsSync("/run/systemd/system") || !existsSync("/usr/bin/systemd-inhibit")) return null;
      return ["/usr/bin/systemd-inhibit", [
        "--what=idle", "--who=OriginRouter", "--why=Active agent session", "--mode=block",
        process.execPath, "-e", "process.stdin.resume()",
      ]];
    }
    case "win32": {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -MemberDefinition '[System.Runtime.InteropServices.DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);' -Name Power -Namespace OriginRouter",
        `$parent = [System.Diagnostics.Process]::GetProcessById(${pid})`,
        "if ([OriginRouter.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }",
        "try { $parent.WaitForExit() } finally { [void][OriginRouter.Power]::SetThreadExecutionState([uint32]2147483648) }",
      ].join("; ");
      return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]];
    }
    default: return null;
  }
}

export class KeepAwakeService {
  constructor({
    hasActivity, subscribe, platform = process.platform, read = readConfig, write = writeConfig,
    power = () => onAcPower(platform), command = inhibitor(platform, process.pid),
    spawn = spawnCommand, pollMs = 3000, idleGraceMs = 5000, now = Date.now,
  }) {
    Object.assign(this, { hasActivity, read, write, power, command, spawn, idleGraceMs, now });
    this.supported = command !== null;
    this.child = null;
    this.closed = false;
    this.refreshing = false;
    this.pending = false;
    this.idleSince = null;
    this.unsubscribe = subscribe?.(() => this.schedule());
    this.timer = setInterval(() => this.schedule(), pollMs);
    this.timer.unref();
    this.schedule();
  }

  get() {
    const configured = this.read().agent?.keepAwake?.mode;
    return {
      mode: modes.has(configured) ? configured : "ac_only",
      supported: this.supported,
      active: Boolean(this.child),
    };
  }

  async set(mode) {
    if (!modes.has(mode)) throw Object.assign(new Error("Invalid keep-awake mode"), { code: "invalid_keep_awake_mode", statusCode: 400 });
    const config = this.read();
    this.write({ ...config, agent: { ...config.agent, keepAwake: { mode } } });
    if (mode === "off") this.release();
    this.schedule();
    return this.get();
  }

  schedule() {
    if (this.closed || !this.supported) return;
    if (this.refreshing) {
      this.pending = true;
      return;
    }
    this.refreshing = true;
    queueMicrotask(async () => {
      try { await this.refresh(); } catch { this.release(); }
      finally {
        this.refreshing = false;
        if (this.pending) {
          this.pending = false;
          this.schedule();
        }
      }
    });
  }

  async refresh() {
    const { mode } = this.get();
    const active = this.hasActivity();
    if (mode === "off" || (!this.child && !active)) {
      this.release();
      return;
    }
    if (mode === "ac_only" && !await this.power()) {
      this.release();
      return;
    }
    if (this.closed || this.get().mode !== mode) return;
    if (!this.hasActivity()) {
      this.idleSince ??= this.now();
      if (this.now() - this.idleSince >= this.idleGraceMs) this.release();
      return;
    }
    this.idleSince = null;
    if (this.child) return;
    const [program, args] = this.command;
    const startedAt = this.now();
    let child;
    try {
      child = this.spawn(program, args, { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    } catch (error) {
      if (unavailableSpawnCodes.has(error.code)) this.supported = false;
      return;
    }
    this.child = child;
    child.stdin?.on("error", () => {});
    const finished = (unavailable) => {
      if (this.child !== child) return;
      this.child = null;
      if (unavailable) this.supported = false;
    };
    child.once("error", (error) => finished(unavailableSpawnCodes.has(error.code)));
    child.once("exit", (code) => finished(
      Number.isInteger(code) && code !== 0 && this.now() - startedAt < startupFailureWindowMs,
    ));
  }

  release() {
    const child = this.child;
    this.child = null;
    this.idleSince = null;
    if (!child) return;
    child.stdin?.end();
    try { child.kill(); } catch {}
  }

  close() {
    this.closed = true;
    this.unsubscribe?.();
    clearInterval(this.timer);
    this.release();
  }
}
