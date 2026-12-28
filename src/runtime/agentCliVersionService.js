import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { redactText } from "../context/tokenEstimator.js";
import { execCommandFile, resolveWindowsCommand } from "../utils/spawn.js";
import { inspectClaudeSdkBinary } from "../utils/installIntegrity.js";
import { agyNativeMenusSupported } from "../adapters/agy/nativeCatalog.js";

const agents = {
  claude: { npm: "@anthropic-ai/claude-code", winget: "Anthropic.ClaudeCode" },
  codex: { npm: "@openai/codex", winget: "OpenAI.Codex" },
  agy: { winget: "Google.AntigravityCLI" },
};
const cacheMs = 15 * 60_000;
const claudeReleaseBase = "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases";
const agyReleaseBase = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const versionPattern = /\bv?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)(?=$|[^\w.-])/i;

const highlights = {
  claude: [{ version: "2.1.296", id: "claude_http_pre_tool_use" }],
  agy: [{ version: "1.5.13", id: "agy_native_menus" }],
};

function parseVersion(value) {
  return String(value || "").match(versionPattern)?.[1] ?? null;
}

function compareVersions(left, right) {
  const pieces = (value) => value.split(/[-.]/);
  const [majorA, minorA, patchA, ...preA] = pieces(left);
  const [majorB, minorB, patchB, ...preB] = pieces(right);
  return Number(majorA) - Number(majorB) || Number(minorA) - Number(minorB)
    || Number(patchA) - Number(patchB) || Number(!preA.length) - Number(!preB.length)
    || preA.join(".").localeCompare(preB.join("."), "en", { numeric: true });
}

function canWrite(path) {
  try { accessSync(path, constants.W_OK); return true; } catch { return false; }
}

function findAgent(agent, env, platform) {
  const directories = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  if (platform !== "win32") {
    directories.push(join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
  }
  const pathEnv = { ...env, PATH: directories.join(delimiter) };
  const candidates = platform === "win32"
    ? [resolveWindowsCommand(agent, pathEnv)]
    : directories.map((directory) => resolve(directory, agent));
  for (const command of candidates) {
    try {
      if (!statSync(command).isFile()) continue;
      accessSync(command, platform === "win32" ? constants.F_OK : constants.X_OK);
      return { command, realPath: realpathSync(command), env: pathEnv };
    } catch {}
  }
  return null;
}

function installSource(agent, binary) {
  if (binary.bundled) return { kind: "bundled" };
  const path = binary.realPath.replaceAll("\\", "/");
  const managed = path.match(/\/(Caskroom|Cellar)\/([\w.+-]+)\//);
  if (managed) {
    const cask = managed[1] === "Caskroom";
    return { kind: cask ? "homebrew_cask" : "homebrew_formula", package: managed[2] };
  }
  if (/\/Microsoft\/WinGet\/(?:Packages|Links)\//i.test(path)) {
    return { kind: "winget", package: agents[agent].winget };
  }
  let npmShim = false;
  if (agents[agent].npm && /\.cmd$/i.test(binary.command)) {
    try {
      const stat = statSync(binary.command);
      npmShim = stat.size < 32_768 && readFileSync(binary.command, "utf8")
        .replaceAll("\\", "/").includes(`node_modules/${agents[agent].npm}/`);
    } catch {}
  }
  if (npmShim || /\/node_modules\//i.test(path)) {
    return { kind: "npm", package: agents[agent].npm };
  }
  if (/\/\.originrouter\/.*\/(?:bundled|vendor)\//i.test(path)) return { kind: "bundled" };
  return { kind: "standalone" };
}

function updateCommand(agent, source) {
  switch (source.kind) {
    case "homebrew_cask": return `brew upgrade --cask ${source.package}`;
    case "homebrew_formula": return `brew upgrade --formula ${source.package}`;
    case "winget": return `winget upgrade --id ${source.package} --exact`;
    case "npm": return source.package ? `npm install --global ${source.package}@latest` : null;
    case "standalone": return `${agent} update`;
    default: return null;
  }
}

async function lookupLatest(agent, source, { platform, arch, run, binary }) {
  let url;
  if (source.kind === "winget") {
    const { stdout } = await run("winget", ["list", "--id", source.package, "--exact", "--source", "winget", "--disable-interactivity"], {
      timeout: 7000, windowsHide: true, env: binary.env,
    });
    const row = stdout.split(/\r?\n/).find((line) => line.includes(source.package));
    const columns = row?.slice(row.indexOf(source.package) + source.package.length).trim().split(/\s+/) ?? [];
    return parseVersion(columns[1]) || parseVersion(columns[0]);
  }
  if (source.kind === "homebrew_cask" || source.kind === "homebrew_formula") {
    const category = source.kind === "homebrew_cask" ? "cask" : "formula";
    url = `https://formulae.brew.sh/api/${category}/${encodeURIComponent(source.package)}.json`;
  } else if (agent === "agy") {
    if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
    const os = platform === "win32" ? "windows" : platform;
    url = `${agyReleaseBase}/manifests/${os}_${arch === "x64" ? "amd64" : arch}.json`;
  } else if (agent === "claude" && source.kind === "standalone") {
    url = `${claudeReleaseBase}/latest`;
  } else if (agent === "codex" && source.kind === "standalone") {
    url = "https://api.github.com/repos/openai/codex/releases/latest";
  } else if (agents[agent].npm) {
    url = `https://registry.npmjs.org/${encodeURIComponent(agents[agent].npm)}/latest`;
  }
  if (!url) return null;
  const response = await fetch(url, { signal: AbortSignal.timeout(6500) });
  if (!response.ok) return null;
  if (agent === "claude" && source.kind === "standalone") return parseVersion(await response.text());
  const data = await response.json();
  return parseVersion(data.version ?? data.versions?.stable ?? data.tag_name);
}

export class AgentCliVersionService {
  constructor({
    activeSessions = () => 0, run = execCommandFile, find = findAgent, latest = lookupLatest,
    writable = canWrite, bundledClaude = inspectClaudeSdkBinary, now = Date.now,
    env = process.env, platform = process.platform, arch = process.arch,
  } = {}) {
    Object.assign(this, { activeSessions, run, find, latest, writable, bundledClaude, now, env, platform, arch });
    this.releases = new Map();
    this.updating = new Set();
  }

  async inspectAgentClis({ forceRefresh = false } = {}) {
    return { runtimes: await Promise.all(Object.keys(agents).map(async (agent) => {
      const { binary, source, current_version } = await this.inspectInstallation(agent);
      if (!binary) return { agent, installed: false };
      const cacheKey = `${agent}:${source.kind}:${source.package || ""}`;
      let release = this.releases.get(cacheKey);
      if (forceRefresh || !release || this.now() - release.checkedAt >= cacheMs) {
        release = {
          checkedAt: this.now(),
          version: Promise.resolve().then(() => this.latest(agent, source, {
            platform: this.platform, arch: this.arch, run: this.run, binary,
          })).then(parseVersion, () => null),
        };
        this.releases.set(cacheKey, release);
      }
      const latest_version = await release.version;
      const update_available = Boolean(current_version && latest_version
        && compareVersions(latest_version, current_version) > 0);
      const release_highlights = update_available && (agent !== "agy" || agyNativeMenusSupported(latest_version))
        ? (highlights[agent] ?? []).filter(({ version }) =>
          compareVersions(version, current_version) > 0 && compareVersions(latest_version, version) >= 0)
        : [];
      return {
        agent, installed: true, path: binary.realPath, install_source: source.kind,
        current_version, latest_version, update_available, runnable: this.runnable(source, binary),
        update_command: updateCommand(agent, source),
        release_highlights,
      };
    })) };
  }

  async inspectInstallation(agent) {
    let binary = this.find(agent, this.env, this.platform);
    if (!binary && agent === "claude") {
      const bundled = this.bundledClaude({ currentPlatform: this.platform, currentArch: this.arch });
      if (bundled.bundledBinaryPath) {
        binary = { command: bundled.bundledBinaryPath, realPath: bundled.bundledBinaryPath, env: this.env, bundled: true };
      }
    }
    if (!binary) return { binary: null };
    const source = installSource(agent, binary);
    let current_version = null;
    try {
      const { stdout, stderr } = await this.run(binary.command, ["--version"], {
        env: binary.env, timeout: 5000, windowsHide: true, maxBuffer: 32_768,
      });
      current_version = parseVersion(stdout) ?? parseVersion(stderr);
    } catch {}
    return { binary, source, current_version };
  }

  runnable(source, binary) {
    return source.kind === "standalone"
      && this.writable(binary.realPath) && this.writable(dirname(binary.realPath))
      && this.writable(dirname(binary.command));
  }

  async updateAgentCli(agent, { force = false } = {}) {
    if (!Object.hasOwn(agents, agent)) return { updated: false, reason: "invalid_agent" };
    if (this.updating.has(agent)) return { updated: false, reason: "update_in_progress" };
    this.updating.add(agent);
    try {
      const { binary, source, current_version } = await this.inspectInstallation(agent);
      if (!binary || !current_version || !this.runnable(source, binary)) {
        return { updated: false, reason: "manual_update_required" };
      }
      const active_sessions = this.activeSessions(agent);
      if (active_sessions > 0 && force !== true) {
        return { updated: false, needs_force_confirmation: true, active_sessions };
      }
      let commandFailed = false;
      let log;
      try {
        log = await this.run(binary.command, ["update"], {
          env: { ...binary.env, CI: "1", NO_COLOR: "1" },
          cwd: homedir(), timeout: 150_000, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 262_144,
        });
      } catch (error) {
        commandFailed = true;
        log = error;
      }
      const output = redactText(stripVTControlCharacters(
        [log?.stdout, log?.stderr].filter(Boolean).join("\n"),
      )).trim().slice(-4096);
      const { current_version: after_version } = await this.inspectInstallation(agent);
      this.releases.clear();
      const updated = Boolean(after_version && compareVersions(after_version, current_version) > 0);
      return {
        updated, before_version: current_version, after_version, output,
        ...(updated ? {} : { reason: commandFailed ? "update_failed" : "version_unchanged" }),
      };
    } finally {
      this.updating.delete(agent);
    }
  }
}
