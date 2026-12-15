import { spawnCommand } from "../utils/spawn.js";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { platform } from "node:os";
import os from "node:os";
import path from "node:path";
import { inheritSystemProxyEnv } from "../utils/systemProxy.js";
import {
  detectClaudeAgentSdkAvailability,
  detectCliAvailability,
  runCapture,
} from "../utils/detect.js";
import {
  detectWindowsGitBash,
  verifyPackageIntegrity,
} from "../utils/installIntegrity.js";
import { buildUpdateInstallerEnv, healMissingPlatformPackages } from "../update/coordinator.js";
import { assertNotRunningUnderSudo, handleServiceCommand, isServiceInstalled, waitForLocalApiReady } from "./service.js";
import { ProxyManager } from "../proxy/manager.js";
import { ensureStateDir } from "../persistence/state.js";
import { isInstalled as isProxyInstalled, LITELLM_VERSION } from "../proxy/litellm.js";
import { detectShell, installCompletion, printCompletionActivationHint } from "./completion.js";
import { enableCurrentUserRemoteSignedPolicy, readWindowsPowerShellPolicy } from "../utils/windowsPowerShellPolicy.js";
import {
  ensureManagedPython,
  managedPythonStatus,
  MANAGED_PYTHON_VERSION,
} from "../runtime/managedPython.js";

const NPM_INSTALLER_ENV = Object.freeze({
  // npm installs must remain part of OriginRouter's setup flow. These options
  // disable npm's own prompts and update notifier without relying on a user
  // to answer an inner installer prompt.
  NPM_CONFIG_YES: "true",
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
});

export const AGENT_INSTALLERS = Object.freeze({
  agy: {
    label: "Antigravity CLI (optional)",
    optional: true,
    checks: ["agy", "--version"],
    darwin: { kind: "shell", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", display: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
    linux: { kind: "shell", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", display: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
    win32: {
      kind: "powershell", display: "irm https://antigravity.google/cli/install.ps1 | iex",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "$ErrorActionPreference='Stop'; $p=if($env:HTTPS_PROXY){$env:HTTPS_PROXY}else{$env:HTTP_PROXY}; if($p -match '^https?://'){[Net.WebRequest]::DefaultWebProxy=[Net.WebProxy]::new($p)}; irm https://antigravity.google/cli/install.ps1 | iex"],
    },
  },
  claude: {
    label: "Claude Code",
    checks: ["claude", "--version"],
    darwin: { kind: "npm", packageName: "@anthropic-ai/claude-code", display: "npm install --global @anthropic-ai/claude-code", env: NPM_INSTALLER_ENV },
    linux: { kind: "npm", packageName: "@anthropic-ai/claude-code", display: "npm install --global @anthropic-ai/claude-code", env: NPM_INSTALLER_ENV },
    win32: { kind: "npm", packageName: "@anthropic-ai/claude-code", display: "npm install --global @anthropic-ai/claude-code", env: NPM_INSTALLER_ENV },
  },
  codex: {
    label: "Codex",
    checks: ["codex", "--version"],
    darwin: { kind: "npm", packageName: "@openai/codex", display: "npm install --global @openai/codex", env: NPM_INSTALLER_ENV },
    linux: { kind: "npm", packageName: "@openai/codex", display: "npm install --global @openai/codex", env: NPM_INSTALLER_ENV },
    win32: { kind: "npm", packageName: "@openai/codex", display: "npm install --global @openai/codex", env: NPM_INSTALLER_ENV },
  },
});

async function runInstaller(installer) {
  const env = installerEnvironment(installer);
  if (installer.kind === "npm") {
    const command = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmEnv = buildUpdateInstallerEnv(env);
    let result = await runProcess(command, ["install", "--global", "--include=optional", installer.packageName], { env: npmEnv });
    if (!result.ok && !result.signal) {
      console.log(`Retrying ${installer.label} installation after transient failure...`);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      result = await runProcess(command, ["install", "--global", "--include=optional", installer.packageName], { env: npmEnv });
    }
    return result;
  }
  if (installer.kind === "brew") {
    return runProcess("brew", installer.args, { env });
  }
  if (installer.kind === "powershell") {
    return runProcess("powershell.exe", installer.args, { env });
  }
  // `curl | bash` exits with the LAST command's status: if curl fails (403,
  // DNS, …) the receiving bash gets empty input and still exits 0, silently
  // swallowing the failure. pipefail propagates curl's status instead.
  return runProcess("bash", ["-c", `set -o pipefail; ${installer.command}`], { env });
}

export function installerEnvironment(installer, baseEnv = process.env) {
  return inheritSystemProxyEnv({
    ...baseEnv,
    ...(installer.env || {}),
  });
}

function runProcess(command, args, { env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawnCommand(command, args, { stdio: "inherit", env });
    child.once("error", (error) => resolve({ ok: false, error }));
    child.once("exit", (code, signal) => resolve({ ok: code === 0, code, signal }));
  });
}

/**
 * Make binaries installed by npm or a user-level installer visible to this
 * process immediately. Updating a shell profile cannot update the parent
 * shell that launched `originrouter setup`, so verification must refresh the
 * child process environment itself.
 */
export async function refreshAgentPath({ env = process.env, platformName = process.platform } = {}) {
  const separator = platformName === "win32" ? ";" : ":";
  const candidates = [];
  const npmCommand = platformName === "win32" ? "npm.cmd" : "npm";
  const npmPrefix = await runCapture(npmCommand, ["prefix", "--global"], { timeoutMs: 5000 });
  if (npmPrefix.ok) {
    const prefix = npmPrefix.output.split("\n").map((line) => line.trim()).find(Boolean);
    if (prefix) candidates.push(platformName === "win32" ? prefix : path.join(prefix, "bin"));
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (home) {
    candidates.push(path.join(home, ".local", "bin"));
    candidates.push(path.join(home, ".npm-global", "bin"));
  }
  if (platformName === "win32" && env.APPDATA) candidates.push(path.join(env.APPDATA, "npm"));
  if (platformName === "win32" && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, "agy", "bin"));

  const existing = String(env.PATH || "").split(separator).filter(Boolean);
  const merged = [...candidates, ...existing].filter((value, index, values) => values.indexOf(value) === index);
  env.PATH = merged.join(separator);
  return merged;
}

async function ask(rl, question, defaultValue = true) {
  const suffix = defaultValue ? " [Y/n] " : " [y/N] ";
  const answer = (await rl.question(`${question}${suffix}`)).trim().toLowerCase();
  if (!answer) return defaultValue;
  return answer === "y" || answer === "yes";
}

async function confirmPowerShellCompletion(rl) {
  const policy = readWindowsPowerShellPolicy();
  if (!policy.blocksLocalScripts) return true;
  if (policy.gpoLocked) {
    console.log(`! Skipped PowerShell tab completion: execution policy is locked by Windows Group Policy (${policy.effective}).`);
    console.log("  All `originrouter` commands work normally without tab completion.");
    return false;
  }

  console.log(`! PowerShell tab completion needs local scripts, but the current execution policy is ${policy.effective}.`);
  console.log("  Writing to your PowerShell profile without allowing local scripts would show a red security error on every new terminal.");
  const allowed = await ask(rl, "Allow local PowerShell scripts for your user (`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`) so tab completion can load?", false);
  if (allowed) {
    const { ok, error } = enableCurrentUserRemoteSignedPolicy();
    if (ok) return true;
    console.log("! Skipped PowerShell tab completion: could not enable RemoteSigned for your user.");
    if (error) console.log(`  ${error.replaceAll("\n", "\n  ")}`);
  } else {
    console.log("! Skipped PowerShell tab completion so future terminals do not show execution policy errors.");
  }
  console.log("  To enable it later:");
  console.log("    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned");
  console.log("    originrouter completion install --shell powershell");
  return false;
}

function installerFor(agent, currentPlatform) {
  const definition = AGENT_INSTALLERS[agent];
  if (currentPlatform === "darwin") {
    return definition.darwin || definition.linux;
  }
  return definition[currentPlatform] || null;
}

async function installProxyRuntime(pythonCommand) {
  const stateDir = ensureStateDir();
  const proxy = new ProxyManager({ stateDir, pythonCommand });
  try {
    const result = await proxy.install({ version: LITELLM_VERSION });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

export async function verifySetupEnvironment({ includeProxy = true, includeAgy = false } = {}) {
  await refreshAgentPath();
  const stateDir = ensureStateDir();
  const serviceInstalled = isServiceInstalled();
  const proxy = new ProxyManager({ stateDir });
  const [claude, claudeSdk, codex, python, serviceReady, proxyReady] = await Promise.all([
    detectCliAvailability("claude"),
    detectClaudeAgentSdkAvailability(),
    detectCliAvailability("codex"),
    managedPythonStatus(stateDir),
    serviceInstalled
      ? waitForLocalApiReady({ timeoutMs: 3000 }).then(() => true, () => false)
      : Promise.resolve(false),
    includeProxy ? proxy.verifyInstall(LITELLM_VERSION) : Promise.resolve(false),
  ]);
  const codexAppServer = codex.available
    ? await runCapture("codex", ["app-server", "--help"], { timeoutMs: 4000 })
    : { ok: false };
  const checks = [
    { name: "Claude Code", ok: claude.available, detail: claude.version || "not available on PATH" },
    {
      name: "Claude Code SDK",
      ok: claudeSdk.available,
      detail: claudeSdk.available
        ? claudeSdk.detail
        : `${claudeSdk.detail || "native binary missing"} — run \`originrouter update --repair\``,
    },
    { name: "Codex", ok: codex.available && codexAppServer.ok, detail: !codex.available ? "not available on PATH" : codexAppServer.ok ? (codex.version || "installed") : "app-server is unavailable" },
    { name: "Background service", ok: serviceInstalled && serviceReady, detail: !serviceInstalled ? "not installed" : serviceReady ? "installed and running" : "installed but not ready" },
  ];
  const gitBash = detectWindowsGitBash();
  if (gitBash.applicable) {
    checks.splice(2, 0, {
      name: "Git Bash (Windows)",
      ok: gitBash.available,
      detail: gitBash.available
        ? gitBash.path
        : "not found — required by Claude Code on Windows (install via `winget install --id Git.Git -e` or https://git-scm.com/downloads/win)",
    });
  }
  if (includeAgy) {
    const agy = await detectCliAvailability("agy");
    const acp = agy.available ? await runCapture("agy", ["acp", "--help"], { timeoutMs: 4000 }) : { ok: false };
    checks.push({ name: "Antigravity CLI", ok: agy.available && acp.ok, detail: !agy.available ? "not available on PATH" : !acp.ok ? "ACP is unavailable; update agy" : agy.version });
  }
  if (includeProxy) {
    checks.splice(2, 0,
      { name: "Managed Python", ok: python.available, detail: python.available ? `${python.version} at ${python.path}` : "not installed" },
      { name: "Local Proxy runtime", ok: proxyReady, detail: proxyReady ? `LiteLLM ${LITELLM_VERSION}` : isProxyInstalled(stateDir, LITELLM_VERSION) ? "installed files failed verification" : "not installed" },
    );
  }
  return checks;
}

function printSetupVerification(checks) {
  console.log("\nInstallation verification");
  for (const check of checks) console.log(`  ${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`);
  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
    console.error(`\nInstallation is incomplete (${failed.length} check${failed.length === 1 ? "" : "s"} failed). Re-run \`originrouter setup\` after resolving the reported issue.`);
    return false;
  }
  console.log("\n✓ OriginRouter is ready.");
  console.log("\nContinue in OriginRouter App");
  console.log("Open the App to review this device, manage model routes, follow Agent sessions, and handle approvals:");
  console.log("https://originrouter.com/app\n");
  return true;
}

export async function handleSetupCommand(args = []) {
  assertNotRunningUnderSudo({ command: ["setup", ...args].join(" ") });
  const flags = new Set(args);
  const dryRun = flags.has("--dry-run");
  const verifyOnly = flags.has("--verify");
  const nonInteractive = flags.has("--yes") || dryRun || verifyOnly;
  // Proxy is part of the complete first-run environment. Keep --proxy as a
  // backwards-compatible explicit alias, and offer --no-proxy for the rare
  // case where a user does not need local Provider routing.
  const skipProxy = flags.has("--no-proxy") || flags.has("--noproxy");
  let includeAgy = flags.has("--with-agy");
  if (!nonInteractive && (!input.isTTY || !output.isTTY)) {
    throw new Error("`originrouter setup` requires an interactive terminal. Re-run it in a terminal, or use `--yes`.");
  }

  const currentPlatform = platform();
  await refreshAgentPath();
  if (verifyOnly) {
    printSetupVerification(await verifySetupEnvironment({ includeProxy: !skipProxy, includeAgy }));
    return;
  }

  const [claude, codex, managedPython, agy] = await Promise.all([
    detectCliAvailability("claude"),
    detectCliAvailability("codex"),
    managedPythonStatus(ensureStateDir()),
    detectCliAvailability("agy"),
  ]);
  const missing = [
    ["claude", claude],
    ["codex", codex],
  ].filter(([, result]) => !result.available).map(([agent]) => agent);

  const rl = nonInteractive ? null : createInterface({ input, output });
  try {
    console.log("\nOriginRouter setup\n");
    console.log("Required runtimes");
    console.log(`  ${claude.available ? "✓" : "✗"} Claude Code${claude.version ? ` (${claude.version})` : ""}`);
    console.log(`  ${codex.available ? "✓" : "✗"} Codex${codex.version ? ` (${codex.version})` : ""}`);
    console.log(`  ${managedPython.available ? "✓" : skipProxy ? "○" : "✗"} Managed Python ${managedPython.available ? managedPython.version : skipProxy ? "not needed (--no-proxy)" : `${MANAGED_PYTHON_VERSION} will be installed`}`);
    console.log("");
    console.log(`  ${agy.available ? "✓" : "○"} Antigravity CLI (optional)${agy.version ? ` (${agy.version})` : ""}`);
    if (!includeAgy && !agy.available && !nonInteractive) {
      includeAgy = await ask(rl, "Install optional Antigravity CLI using Google's official installer? Requires access to Google's download and sign-in services.", false);
    }
    if (includeAgy && !agy.available) missing.push("agy");

    const installAgents = missing.length > 0
      ? (nonInteractive || await ask(rl, `Install selected missing runtimes (${missing.map((agent) => AGENT_INSTALLERS[agent].label).join(" and ")})?`, true))
      : false;
    // The background service is not an optional feature: it is the machine's
    // only relay connection, the local API every CLI command talks through,
    // and the pipe remote-coding callers publish into. An installation
    // without it cannot do anything at all — local sessions included — so a
    // refusal is a refusal of setup itself, not of one component.
    const installService = nonInteractive || await ask(
      rl,
      "Install and start the OriginRouter background service? It is required — there is no usable installation without it.",
      true,
    );
    if (!installService) {
      console.log("The OriginRouter background service is required; setup cannot continue without it.");
      process.exitCode = 2;
      return;
    }
    const installProxy = !skipProxy;

    const plan = [];
    if (installAgents) {
      for (const agent of missing) {
        const installer = installerFor(agent, currentPlatform);
        if (installer) plan.push(`${AGENT_INSTALLERS[agent].label}: ${installer.display}`);
        else plan.push(`${AGENT_INSTALLERS[agent].label}: no supported installer for this platform`);
      }
    }
    if (installService) plan.push("OriginRouter background service: install and start");
    if (installProxy) {
      if (!managedPython.available) plan.push(`Managed Python ${MANAGED_PYTHON_VERSION}: install in the OriginRouter runtime directory`);
      plan.push(`Local Proxy runtime: ensure LiteLLM ${LITELLM_VERSION} is installed`);
    }
    if (plan.length === 0) {
      console.log("Everything selected is already installed.\n");
      if (!dryRun) printSetupVerification(await verifySetupEnvironment({ includeProxy: !skipProxy, includeAgy }));
      return;
    }

    console.log("\nSetup plan");
    for (const item of plan) console.log(`  • ${item}`);
    const confirmed = dryRun || nonInteractive || await ask(rl, "\nProceed with this plan?", true);
    if (!confirmed) {
      console.log("Setup cancelled.");
      process.exitCode = 2;
      return;
    }

    if (!dryRun) {
      const integrity = verifyPackageIntegrity(undefined, {
        loadNative: false,
        allowFallbackClaude: false,
      });
      if (!integrity.ok && integrity.missingPackages.length > 0) {
        console.log(`\nRestoring missing runtime package(s): ${integrity.missingPackages.join(", ")}...`);
        try {
          const heal = await healMissingPlatformPackages({
            packageRoot: undefined,
            prefixDir: integrity.healPrefixDir,
            command: "npm",
            env: buildUpdateInstallerEnv(process.env, { clearNpmPrefix: true }),
          });
          if (heal.healed) {
            console.log("✓ Runtime platform packages restored.");
          } else {
            console.error(`✗ Runtime platform packages still incomplete: ${heal.integrity?.summary || "unknown error"}`);
            process.exitCode = 1;
          }
        } catch (error) {
          console.error(`✗ Failed to restore missing runtime package(s): ${error.message || error}`);
          process.exitCode = 1;
        }
      }
      if (currentPlatform === "win32" && !detectWindowsGitBash().available) {
        const winget = await runCapture("winget", ["--version"], { timeoutMs: 4000 });
        if (winget.ok) {
          console.log("\nInstalling Git for Windows (required by Claude Code on Windows)...");
          const gitInstall = await runProcess(
            "winget",
            ["install", "--id", "Git.Git", "-e", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements"],
            { env: inheritSystemProxyEnv(process.env) },
          );
          if (gitInstall.ok) {
            console.log("✓ Git for Windows installed.");
          } else {
            console.error("✗ Automatic Git for Windows installation did not complete. Install from https://git-scm.com/downloads/win.");
          }
        }
      }
    }

    if (installAgents && !dryRun) {
      for (const agent of missing) {
        const installer = installerFor(agent, currentPlatform);
        if (!installer) {
          console.error(`\n✗ ${AGENT_INSTALLERS[agent].label}: no supported installer for ${currentPlatform}.`);
          process.exitCode = 1;
          continue;
        }
        console.log(`\nInstalling ${AGENT_INSTALLERS[agent].label}...`);
        const result = await runInstaller(installer);
        if (!result.ok) {
          console.error(`✗ ${AGENT_INSTALLERS[agent].label} installation failed.`);
          if (installer.kind === "npm") {
            console.error(`  npm package: ${installer.packageName}`);
            if (result.error?.message) console.error(`  ${result.error.message}`);
          }
          process.exitCode = 1;
          continue;
        }
        await refreshAgentPath();
        const check = await detectCliAvailability(agent);
        if (!check.available) {
          console.error(`✗ ${AGENT_INSTALLERS[agent].label} was installed, but its command is not available on PATH.`);
          console.error("  The setup process refreshed npm and user-level bin directories; open a new terminal and rerun setup if needed.");
          process.exitCode = 1;
        } else if (agent === "codex") {
          const appServer = await runCapture("codex", ["app-server", "--help"], { timeoutMs: 4000 });
          if (!appServer.ok) {
            console.error("✗ Codex is installed, but this version does not expose the required app-server command.");
            process.exitCode = 1;
          } else {
            console.log(`✓ Codex ${check.version || "installed"} (app-server ready)`);
          }
        } else {
          console.log(`✓ ${AGENT_INSTALLERS[agent].label} ${check.version || "installed"}`);
        }
      }
    }

    if (installService && !dryRun) {
      console.log("\nInstalling OriginRouter background service...");
      try {
        await handleServiceCommand(["install"]);
        await handleServiceCommand(["start"]);
        console.log("✓ OriginRouter background service is running.");
      } catch (error) {
        const message = String(error?.message || error);
        console.error(`✗ Background service setup failed: ${message}`);
        if (platform() === "win32" && /administrator rights|Access is denied|拒绝访问/i.test(message)) {
          console.error("  This machine requires administrator rights to register scheduled tasks.");
          console.error("  Fix: open an elevated PowerShell once and run `originrouter service install`, then `originrouter service start`.");
        }
        // Best-effort diagnostics so users can paste actionable context.
        try {
          const { execFileSync } = await import("node:child_process");
          for (const [cmd, args] of [
            ["systemctl", ["--user", "status", "originrouter.service", "--no-pager", "-l"]],
            ["journalctl", ["--user", "-u", "originrouter.service", "-n", "20", "--no-pager"]],
          ]) {
            try {
              const output = execFileSync(cmd, args, {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
                timeout: 10_000,
              });
              if (output?.trim()) console.error(`\n--- ${cmd} ${args.slice(0, 3).join(" ")} ---\n${output.trim()}`);
            } catch (diagError) {
              const diagOutput = [diagError?.stdout, diagError?.stderr].filter(Boolean).join("\n");
              if (diagOutput.trim()) console.error(`\n--- ${cmd} ---\n${diagOutput.trim()}`);
            }
          }
        } catch {
          // Diagnostics are best-effort only.
        }
        console.error("\nYou can retry the service step later with `originrouter service install && originrouter service start`.");
        process.exitCode = 1;
      }
    }

    if (installProxy && !dryRun) {
      console.log("\nPreparing managed Python...");
      try {
        const python = await ensureManagedPython(ensureStateDir());
        console.log(`✓ Managed Python ${python.version} ${python.alreadyInstalled ? "is ready" : "installed"}.`);
        console.log("\nInstalling Local Proxy runtime...");
        const result = await installProxyRuntime(python.path);
        if (!result.ok) {
          console.error(`✗ Local Proxy was not installed: ${result.error}`);
          process.exitCode = 1;
        } else {
          console.log("✓ Local Proxy runtime installed. Configure a Provider before starting it.");
        }
      } catch (error) {
        console.error(`✗ Managed Python setup failed: ${error.message || error}`);
        process.exitCode = 1;
      }
    }

    if (!dryRun && !nonInteractive) {
      const shell = detectShell();
      if (shell && await ask(rl, `Configure OriginRouter shell completion for ${shell}?`, false) &&
          (shell !== "powershell" || currentPlatform !== "win32" || await confirmPowerShellCompletion(rl))) {
        try {
          const result = installCompletion(shell);
          console.log(result.changed
            ? `✓ Shell completion configured for ${shell}.`
            : `✓ Shell completion is already configured for ${shell}.`);
          printCompletionActivationHint(shell, result.file);
        } catch (error) {
          console.error(`✗ Shell completion setup failed: ${error.message || error}`);
          process.exitCode = 1;
        }
      }
    }

    if (dryRun) {
      console.log("\nDry run complete. No installation or service changes were made.\n");
    } else {
      printSetupVerification(await verifySetupEnvironment({ includeProxy: !skipProxy, includeAgy }));
    }
  } finally {
    rl?.close();
  }
}
