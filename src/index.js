import { startDaemon } from "./daemon/daemon.js";
import { runWindowsDaemonSupervisor } from "./daemon/windowsSupervisor.js";
import { DEFAULT_BIND_ADDRESS } from "./local/localApi.js";
import { loopbackDialHost } from "./local/localApiHttp.js";
import {
  CLAUDE_CONFIG_KEYS,
  CLAUDE_CONTEXT_ENV_KEYS,
  CLAUDE_CREDENTIAL_SETTINGS_FIELDS,
  CLAUDE_TRANSPORT_ENV_KEYS,
  buildAgentProviderEnv,
  buildClaudeSettingsOverride,
  maskSecret,
  remoteCodingRouteTarget,
  resolveClaudeContextEnv,
  setClaudeConfigValue,
  unsetClaudeConfigValue,
  willRouteRemoteCoding,
} from "./config/claudeConfig.js";
import { loadEffortCatalogue } from "./runtime/modelEffortCatalog.js";
import { readClaudeForeignSettings } from "./adapters/claude/settingsConflicts.js";
import {
  addProvider,
  applyProviderUpdate,
  buildProviderEnv,
  doctorProvider,
  normalizeProviderForRead,
  removeProvider,
  setClaudeRouteFromProvider,
  setCurrentProvider,
  takeUpdateWarnings,
} from "./config/providers.js";
import {
  CODEX_MAIN_ALIAS,
  MAIN_ALIAS,
  ROUTE_AGENTS,
  ROUTE_DEFS,
  clearRoute,
  effectiveRoutes,
  getAgentRoutes,
  getAllRoutes,
  getRoutes,
  hashRoutes,
  replaceAgentRoutes,
  setRoute,
} from "./config/routes.js";
import { claudeRoutesMigrationWarning } from "./config/migration.js";
import { LITELLM_VERSION } from "./proxy/litellm.js";
import { DEFAULT_ORIGINROUTER_CONTROL_BASE_URL } from "./config/providerRoutes.js";
import { enabledProviderModelEntries } from "./config/providerModels.js";
import { ProxyManager } from "./proxy/manager.js";
import { readLocalProxySnapshot, NOOP_REMOTE_CODING_SNAPSHOT, snapshotRemoteCodingStatus, staticProxyStatusFn } from "./proxy/snapshot.js";
import { RemoteCodingProxyManager } from "./proxy/remoteCodingProxyManager.js";
import { runLocalAgentSession } from "./local/localAgentSession.js";
import { readSessions } from "./persistence/sessionLog.js";
import { AgentCatalog } from "./persistence/agentCatalog.js";
import { deleteLocalAgentConversation } from "./agent/agentConversationDeletion.js";
import { createInterface as createPrompt } from "node:readline/promises";
import { AgentBudgetStore } from "./agent/agentBudgetStore.js";
import {
  ensureStateDir,
  ensureDevice,
  getStateDir,
  readConfig,
  readDaemonState,
  readDevice,
  writeConfig,
} from "./persistence/state.js";
import { installDpopFetch } from "./security/dpopRegistration.js";
import { handleLocalApiCommand, handleLocalConfigCommand, handleTokenCommand } from "./commands/localApi.js";
import { handleRemoteCommand } from "./commands/remote.js";
import { handleCompatibility } from "./commands/compatibility.js";
// Stage 9.8: 集中式 CLI 错误信息产品化。所有 auth 路径的 catch
// 末尾调 formatCliError(err) — 不用手写 console.error。
import { formatCliError, reportCliError } from "./runtime/cliErrors.js";
// Stage 9.8: `originrouter doctor` 诊断命令。
import { runDoctor, printDoctorResults } from "./commands/doctor.js";
import {
  assertNoRunningDaemon,
  assertNotRunningUnderSudo,
  daemonServiceAction,
  handleServiceCommand,
} from "./commands/service.js";
import { handleSetupCommand } from "./commands/setup.js";
import { handleAuthCommand, handleLogin, handleLogout } from "./commands/auth.js";
import {
  handleAgentRouteSetup,
  initializeDefaultCloudRoutes,
  staleCloudRoutes,
} from "./commands/agentRouteSetup.js";
import { handleSecurityCommand } from "./commands/security.js";
import { handleCollaborationCommand } from "./commands/collaboration.js";
import { handleAgentWorkspaceCommand } from "./commands/agentWorkspace.js";
import { handleHistoryCommand } from "./commands/history.js";
import { formatCompletionOutput, handleCompletionCommand } from "./commands/completion.js";
import {
  handleStartupUpdate,
  handleUpdateCommand,
} from "./commands/update.js";
import { setUpdateChannel, setUpdateMode, updateChannelFromConfig, updateModeFromConfig } from "./update/settings.js";
import {
  agentInteractionTimeoutMsFromConfig,
  setAgentInteractionTimeoutMs,
  unsetAgentInteractionTimeoutMs,
} from "./config/agentInteractionTimeout.js";

// Phrased in minutes because that is the unit the old hard-coded value was
// described in, and "300000ms" is not something anyone reads at a glance.
function printInteractionTimeout(config) {
  const ms = agentInteractionTimeoutMsFromConfig(config);
  const value = ms > 0 ? `${(ms / 60_000).toFixed(ms % 60_000 ? 1 : 0)} minutes` : "no deadline (waits for you)";
  console.log(`Blocking request deadline: ${value}`);
}
import {
  cliProviderForShow,
  printAgentHistory,
  printClaudeConfig,
  printProviderList,
  printProviderShow,
  printRouteList,
  printRouteShow,
  printSessions,
} from "./commands/cliOutput.js";
import { parseOptionArgs } from "./commands/shared/cliArgs.js";
import {
  chooseCloudModel,
  chooseRemoteDevice,
  chooseRemoteProvider,
  loadCloudModels,
  loadCliDeviceDirectory,
  loadRemoteCliDevices,
  printCliDevices,
  printCloudModels,
  printRemoteCliDevices,
  printStaleCloudRoutes,
  remoteRouteEligibleDevices,
  remoteProviderName,
} from "./commands/routeSources.js";
import { runClaudeSdkSession } from "./runtime/claudeSdkSession.js";
import { runCodexAppServerSession } from "./runtime/codexAppServerSession.js";
import { runAgyNativeSession } from "./runtime/agyNativeSession.js";
import { runAgentGatewayMcpServer } from "./mcp/agentGatewayServer.js";
import {
  detectClaudeAgentSdkAvailability,
  detectCliAvailability,
  detectNodePtyAvailability,
  detectTmuxAvailability,
} from "./utils/detect.js";
import { DEFAULT_DEVICE_ID, DEFAULT_EXECUTOR, DEFAULT_RELAY_URL, VERSION, currentControlUrl } from "./constants.js";
import {
  agentDetailDefaultFromConfig,
  setAgentDetailDefault,
} from "./runtime/agentDetailProfile.js";
import { readApiToken } from "./persistence/authToken.js";
import {
  agentDefaultsSnapshotFromConfig,
  setAgentDefaults,
} from "./runtime/agentDefaults.js";
import {
  agentSessionLifecycleSnapshotFromConfig,
  formatLifecycleDuration,
  resetAgentSessionLifecycle,
  setAgentSessionLifecycle,
} from "./runtime/agentSessionLifecycle.js";
import { printHelp, printSummaryHelp } from "./commands/help.js";
import { spawnCommand } from "./utils/spawn.js";
import { inheritSystemProxyEnv } from "./utils/systemProxy.js";


export function resolveAgentCommand(command, args = []) {
  if (command === "agy-acp") return { agent: 'agy', runtime: 'agy-acp', args: args.slice() };
  if (command === "agy") {
    return { agent: "agy", runtime: "agy-native", args: args.slice() };
  }
  if (command === "claude") {
    return {
      agent: "claude",
      runtime: "native-pty",
      args: args.includes("--terminal")
        ? args.filter((arg) => arg !== "--terminal")
        : args.slice(),
    };
  }
  if (command === "codex") {
    return { agent: "codex", runtime: "native-pty", args: args.slice() };
  }
  if (command === "claude-sdk" || command === "claude-terminal") {
    return { agent: "claude", runtime: "claude-sdk", args: args.slice() };
  }
  if (command === "codex-terminal" || command === "codex-app-server") {
    return { agent: "codex", runtime: "codex-app-server", args: args.slice() };
  }
  return null;
}

function parseRunArgs(args) {
  if (args[0] === "--") return args.slice(1);
  return args;
}

function runCommand(command, args) {
  if (!command) {
    console.error("Missing command.");
    process.exitCode = 1;
    return;
  }

  // spawnCommand (not raw spawn) so Windows resolves bare names against
  // PATH/PATHEXT and routes npm .cmd shims (claude.cmd, npm.cmd) through
  // cmd.exe — CreateProcess alone cannot run them.
  const child = spawnCommand(command, args, {
    cwd: process.cwd(),
    env: inheritSystemProxyEnv(process.env),
    stdio: "inherit",
  });

  child.on("error", (error) => {
    console.error(error.code === "ENOENT" ? `Command not found: ${command}` : error.message);
    process.exitCode = 1;
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      console.error(`Command terminated by signal: ${signal}`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = code ?? 0;
  });
}

function parseClaudePath(path) {
  const [section, key] = path.split(".");
  if (section !== "claude" || !CLAUDE_CONFIG_KEYS.includes(key)) {
    throw new Error(`Unsupported config key: ${path}`);
  }
  return key;
}

function handleConfig(args) {
  const [action, path, value] = args;
  const config = readConfig();

  if (!action || action === "show") {
    printClaudeConfig(config);
    console.log(`Update mode: ${updateModeFromConfig(config)}`);
    console.log(`Update channel: ${updateChannelFromConfig(config)}`);
    printInteractionTimeout(config);
    return;
  }

  if (action === "set") {
    if (!path || value === undefined) {
      throw new Error("Usage: originrouter config set updates.mode auto|manual|off | originrouter config set updates.channel stable|beta | originrouter config set agent.interactionTimeoutMs <duration> | originrouter config set claude.<key> <value>");
    }
    if (path === "updates.mode") {
      const next = setUpdateMode(config, value);
      writeConfig(next);
      console.log(`Update mode: ${updateModeFromConfig(next)}`);
      return;
    }
    if (path === "updates.channel") {
      const next = setUpdateChannel(config, value);
      writeConfig(next);
      console.log(`Update channel: ${updateChannelFromConfig(next)}`);
      return;
    }
    if (path === "agent.interactionTimeoutMs") {
      const next = setAgentInteractionTimeoutMs(config, value);
      writeConfig(next);
      printInteractionTimeout(next);
      return;
    }
    const key = parseClaudePath(path);
    writeConfig(setClaudeConfigValue(config, key, value));
    printClaudeConfig(readConfig());
    return;
  }

  if (action === "unset") {
    if (!path) {
      throw new Error("Usage: originrouter config unset updates.mode|updates.channel|agent.interactionTimeoutMs|claude.<key>");
    }
    if (path === "updates.mode" || path === "updates.channel") {
      const next = { ...config, updates: { ...(config.updates || {}) } };
      delete next.updates[path.slice("updates.".length)];
      writeConfig(next);
      console.log(path === "updates.mode"
        ? `Update mode: ${updateModeFromConfig(next)}`
        : `Update channel: ${updateChannelFromConfig(next)}`);
      return;
    }
    if (path === "agent.interactionTimeoutMs") {
      const next = unsetAgentInteractionTimeoutMs(config);
      writeConfig(next);
      printInteractionTimeout(next);
      return;
    }
    const key = parseClaudePath(path);
    writeConfig(unsetClaudeConfigValue(config, key));
    printClaudeConfig(readConfig());
    return;
  }

  throw new Error(`Unknown config action: ${action}`);
}

function argumentValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function handleAgentSettings(args) {
  const [section, action, value] = args;
  if (section === "setup") {
    await handleAgentRouteSetup(args.slice(1), { stateDir: ensureStateDir() });
    return;
  }
  if (section === "history") {
    const catalog = new AgentCatalog({ stateDir: ensureStateDir() });
    try {
      catalog.migrateLegacySessions(readSessions());
      if (action === "delete") {
        if (!value) throw new Error("Usage: originrouter agent history delete <conversation-id> [--yes] [--json]");
        const conversation = catalog.getConversation(value);
        if (!args.includes("--yes")) {
          if (!process.stdin.isTTY || !process.stderr.isTTY) {
            throw new Error("Confirm Agent history deletion with --yes when running noninteractively");
          }
          const prompt = createPrompt({ input: process.stdin, output: process.stderr });
          try {
            const title = (conversation?.title || value).replace(/[\x00-\x1f\x7f]/g, " ");
            const answer = await prompt.question(`Delete OriginRouter history for ${title}? Native Agent history and workspace files are kept. [y/N] `);
            if (!/^y(es)?$/i.test(answer.trim())) return;
          } finally { prompt.close(); }
        }
        const result = deleteLocalAgentConversation(catalog, value);
        if (args.includes("--json")) console.log(JSON.stringify(result));
        else console.log({
          sync_pending: "Removed on this device. Waiting to sync with the account.",
          removed: "Agent conversation removed.",
        }[result.state]);
        return;
      }
      if (action === "show") {
        if (!value) {
          throw new Error("Usage: originrouter agent history show <conversation-id> [--json]");
        }
        const conversation = catalog.getConversation(value);
        if (!conversation) throw new Error(`Agent conversation not found: ${value}`);
        if (args.includes("--json")) console.log(JSON.stringify(conversation, null, 2));
        else printAgentHistory([conversation]);
        return;
      }
      const records = catalog.listConversations({
        search: argumentValue(args, "--search") || "",
        agent: argumentValue(args, "--agent") || "",
        deviceId: argumentValue(args, "--device") || "",
        workspaceId: argumentValue(args, "--workspace") || "",
        status: argumentValue(args, "--status") || "",
        limit: argumentValue(args, "--limit") || 50,
        includeArchived: args.includes("--archived"),
      });
      if (args.includes("--json")) console.log(JSON.stringify(records, null, 2));
      else printAgentHistory(records);
    } finally {
      catalog.close();
    }
    return;
  }
  if (section === "budget") {
    const store = new AgentBudgetStore({ stateDir: ensureStateDir() });
    try {
      const snapshot = store.snapshot();
      if (!action || action === "show") {
        console.log(JSON.stringify(snapshot, null, 2));
        return;
      }
      const scope = value;
      if (!["device", "claude", "codex"].includes(scope)) {
        throw new Error(
          "Usage: originrouter agent budget set|clear device|claude|codex [options]",
        );
      }
      const policies = {
        device: snapshot.device.policy,
        agents: {
          claude: snapshot.agents.claude.policy,
          codex: snapshot.agents.codex.policy,
        },
      };
      const target = action === "clear"
        ? {}
        : {
            daily_token_limit: argumentValue(args, "--daily-tokens"),
            weekly_token_limit: argumentValue(args, "--weekly-tokens"),
            daily_amount_limit_micros: amountMicros(
              argumentValue(args, "--daily-amount"),
            ),
            weekly_amount_limit_micros: amountMicros(
              argumentValue(args, "--weekly-amount"),
            ),
            currency: argumentValue(args, "--currency") || "USD",
            enforcement: argumentValue(args, "--enforcement") || "block",
          };
      if (action !== "set" && action !== "clear") {
        throw new Error(
          "Usage: originrouter agent budget show|set|clear device|claude|codex",
        );
      }
      if (scope === "device") policies.device = target;
      else policies.agents[scope] = target;
      console.log(JSON.stringify(store.setPolicies(policies), null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (section === "defaults") {
    if (!action || action === "show") {
      console.log(JSON.stringify(agentDefaultsSnapshotFromConfig(readConfig()), null, 2));
      return;
    }
    if (action !== "set") {
      throw new Error(
        "Usage: originrouter agent defaults [show | set [--runtime claude|codex|agy] [--permission manual|guarded|unrestricted|custom] [--policy <id-or-path>]]",
      );
    }
    const opts = parseOptionArgs(args.slice(2));
    const current = readConfig();
    const currentSnapshot = agentDefaultsSnapshotFromConfig(current);
    const changingPermission = Boolean(
      opts["--permission"] || opts["--autonomy"] || opts["--policy"],
    );
    const payload = {
      runtime: opts["--runtime"] || currentSnapshot.runtime,
      permissionProfile: opts["--permission"] || opts["--autonomy"] || currentSnapshot.permission_profile,
      preserveExistingPermission: !changingPermission,
      ...(opts["--policy"] ? { policyReference: opts["--policy"] } : {}),
    };
    const next = setAgentDefaults(current, payload, { deviceId: current.deviceId });
    writeConfig(next);
    await notifyLocalDaemonConfigChanged("/agent/defaults", payload);
    console.log(JSON.stringify(agentDefaultsSnapshotFromConfig(next), null, 2));
    return;
  }
  if (section === "lifecycle") {
    const jsonOutput = args.includes("--json");
    const filteredArgs = args.filter((arg) => arg !== "--json");
    const sub = filteredArgs[1];
    const formatLifecycleText = (hours) => (
      hours > 0 ? `${formatLifecycleDuration(hours)} (${hours}h)` : "never"
    );
    const printLifecycle = (snapshot) => {
      if (jsonOutput) {
        console.log(JSON.stringify(snapshot, null, 2));
      } else {
        console.log(
          `Auto-stop inactive managed sessions: ${formatLifecycleText(snapshot.idle_stop_after_hours)}`,
        );
        console.log(
          `Auto-delete stopped inactive sessions: ${formatLifecycleText(snapshot.idle_delete_after_hours)}`,
        );
      }
    };
    if (!sub || sub === "show") {
      printLifecycle(agentSessionLifecycleSnapshotFromConfig(readConfig()));
      return;
    }
    if (sub === "reset") {
      const next = resetAgentSessionLifecycle(readConfig());
      writeConfig(next);
      const snapshot = agentSessionLifecycleSnapshotFromConfig(next);
      await notifyLocalDaemonConfigChanged("/agent/lifecycle", {
        idle_stop_after_hours: snapshot.idle_stop_after_hours,
        idle_delete_after_hours: snapshot.idle_delete_after_hours,
      });
      printLifecycle(snapshot);
      return;
    }
    if (sub !== "set") {
      throw new Error(
        "Usage: originrouter agent lifecycle [show | set [--stop-after <duration|never>] [--delete-after <duration|never>] | reset] [--json]",
      );
    }
    const opts = parseOptionArgs(filteredArgs.slice(2));
    const hasStop = Object.prototype.hasOwnProperty.call(opts, "--stop-after");
    const hasDelete = Object.prototype.hasOwnProperty.call(opts, "--delete-after");
    if (!hasStop && !hasDelete) {
      throw new Error(
        "Specify --stop-after <duration|never> and/or --delete-after <duration|never> (e.g. 12h, 3d, 30d, never).",
      );
    }
    const payload = {
      ...(hasStop ? { idleStopAfterHours: opts["--stop-after"] } : {}),
      ...(hasDelete ? { idleDeleteAfterHours: opts["--delete-after"] } : {}),
    };
    const previous = agentSessionLifecycleSnapshotFromConfig(readConfig());
    const next = setAgentSessionLifecycle(readConfig(), payload);
    writeConfig(next);
    const snapshot = agentSessionLifecycleSnapshotFromConfig(next);
    await notifyLocalDaemonConfigChanged("/agent/lifecycle", {
      idle_stop_after_hours: snapshot.idle_stop_after_hours,
      idle_delete_after_hours: snapshot.idle_delete_after_hours,
    });
    printLifecycle(snapshot);
    const tightenedDelete = snapshot.idle_delete_after_hours > 0
      && (
        previous.idle_delete_after_hours === 0
        || snapshot.idle_delete_after_hours < previous.idle_delete_after_hours
      );
    if (!jsonOutput && tightenedDelete) {
      console.log(
        `Note: Stopped conversations inactive for over ${formatLifecycleDuration(snapshot.idle_delete_after_hours)} (and stopped for at least 24h) will be cleaned automatically; local native agent files are unaffected.`,
      );
    }
    return;
  }
  if (section !== "detail") {
    throw new Error(
      "Usage: originrouter agent setup [--cloud|--native] | " +
      "originrouter agent defaults [show|set] | " +
      "originrouter agent lifecycle [show|set|reset] | " +
      "originrouter agent detail [set concise|standard|detailed] | " +
      "originrouter agent budget [show|set|clear] | " +
      "originrouter agent history [options]",
    );
  }
  if (!action || action === "show") {
    console.log(agentDetailDefaultFromConfig(readConfig()));
    return;
  }
  if (action !== "set" || !value) {
    throw new Error("Usage: originrouter agent detail set concise|standard|detailed");
  }
  const next = setAgentDetailDefault(readConfig(), value);
  writeConfig(next);
  console.log(`Agent detail default: ${agentDetailDefaultFromConfig(next)}`);
}

async function notifyLocalDaemonConfigChanged(path, body = {}) {
  try {
    const state = readDaemonState();
    const baseUrl = String(state?.localApiBaseUrl || "").replace(/\/+$/, "");
    const token = readApiToken(ensureStateDir());
    if (!baseUrl || !token) return;
    await fetch(`${baseUrl}${path}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Local daemon is optional (e.g. offline/standalone CLI). Config is already persisted.
  }
}

function amountMicros(value) {
  if (value == null || value === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Agent budget amount must be a positive number");
  }
  return Math.round(amount * 1_000_000);
}

function handleClaudeConfig(args) {
  const options = parseOptionArgs(args);
  let config = readConfig();

  const updates = {
    "--base-url": "baseUrl",
    "--api-key": "apiKey",
    "--model": "model",
  };

  for (const [option, key] of Object.entries(updates)) {
    if (options[option]) {
      config = setClaudeConfigValue(config, key, options[option]);
    }
  }

  writeConfig(config);
  printClaudeConfig(readConfig());
}

function parseProviderAddOptions(rest) {
  // parseOptionArgs can't handle a positional <name>, so consume the first
  // remaining arg manually and pass the rest through parseOptionArgs.
  const name = rest[0];
  const opts = parseOptionArgs(rest.slice(1));
  if (!name) {
    throw new Error(
      "Usage: originrouter provider add <name> [--type litellm] [--base-url <u>] [--model <m>] " +
      "[--engine <e>] [--litellm-provider <id>] [--api-key <k>] [--auth-token <k>] " +
      "[--organization <o>] [--api-version <v>] [--aws-region <r>] " +
      "[--aws-access-key-id <id>] [--aws-secret-access-key <k>] " +
      "[--aws-session-token <t>] [--aws-profile-name <p>] " +
      "[--aws-bedrock-runtime-endpoint <u>] [--aws-role-name <r>] " +
      "[--aws-session-name <n>] [--aws-web-identity-token <t>] " +
      "[--aws-sts-endpoint <u>] [--sagemaker-base-url <u>] " +
      "[--vertex-project <id>] [--vertex-location <loc>] " +
      "[--vertex-credentials <json>] " +
      "[--google-application-credentials <path>] " +
      "[--azure-ad-token <t>] [--hf-token <t>]",
    );
  }
  // Stage 7.7: only include a key when its CLI flag was explicitly provided.
  // Otherwise addProvider's strict unknown-field check sees every flag in the
  // catalog and rejects (e.g. a `provider add custom_openai --api-key k --model m`
  // invocation should not send `awsRegion`, `vertexProject`, etc.).
  //
  // Manual provider writes are local LiteLLM-only. Cloud and remote records
  // are generated by their login-backed route commands.
  const out = { name, type: opts["--type"], litellmProvider: opts["--litellm-provider"] };
  const flagMap = {
    "--base-url": "baseUrl",
    "--api-key": "apiKey",
    "--auth-token": "authToken",
    "--organization": "organization",
    "--model": "model",
    "--api-version": "apiVersion",
    "--aws-region": "awsRegion",
    "--aws-access-key-id": "awsAccessKeyId",
    "--aws-secret-access-key": "awsSecretAccessKey",
    "--aws-session-token": "awsSessionToken",
    "--aws-profile-name": "awsProfileName",
    "--aws-bedrock-runtime-endpoint": "awsBedrockRuntimeEndpoint",
    "--aws-role-name": "awsRoleName",
    "--aws-session-name": "awsSessionName",
    "--aws-web-identity-token": "awsWebIdentityToken",
    "--aws-sts-endpoint": "awsStsEndpoint",
    "--sagemaker-base-url": "sagemakerBaseUrl",
    "--vertex-project": "vertexProject",
    "--vertex-location": "vertexLocation",
    "--vertex-credentials": "vertexCredentials",
    "--google-application-credentials": "googleApplicationCredentials",
    "--azure-ad-token": "azureAdToken",
    "--hf-token": "hfToken",
  };
  for (const [flag, key] of Object.entries(flagMap)) {
    if (opts[flag] !== undefined && opts[flag] !== "") out[key] = opts[flag];
  }

  // Remote and OriginRouter Cloud records are generated by their route
  // commands. Manual provider writes remain local LiteLLM-only.
  if (opts["--device-id"] != null && opts["--device-id"] !== "") {
    out.deviceId = opts["--device-id"];
  }
  if (opts["--target"] != null && opts["--target"] !== "") {
    if (opts["--target"] !== "proxy" && opts["--target"] !== "agent") {
      throw new Error(`--target must be 'proxy' or 'agent' (got '${opts["--target"]}')`);
    }
    out.target = opts["--target"];
  }
  if (opts["--engine"] != null && opts["--engine"] !== "") {
    if (opts["--engine"] !== "litellm") {
      throw new Error(`--engine must be 'litellm' in Stage 9.0 (got '${opts["--engine"]}')`);
    }
    out.engine = opts["--engine"];
  }
  return out;
}

function handleProvider(args) {
  const [action, name, ...rest] = args;
  let config = readConfig();

  if (!action || action === "list") return printProviderList(config);

  if (action === "show") {
    if (!name) throw new Error("Usage: originrouter provider show <name>");
    return printProviderShow(cliProviderForShow(config, name));
  }

  if (action === "add") {
    const opts = parseProviderAddOptions([name, ...rest]);
    assertManualProviderWriteIsLocalProxy(config, opts, "add");
    const next = addProviderFromFlags(config, opts);
    writeConfig(next);
    return printProviderShow(cliProviderForShow(readConfig(), opts.name));
  }

  if (action === "update") {
    if (!name) throw new Error("Usage: originrouter provider update <name> [flags...]");
    const opts = parseProviderAddOptions([name, ...rest]);
    assertManualProviderWriteIsLocalProxy(config, opts, "update");
    const result = updateProviderFromFlags(config, name, opts);
    const warnings = takeUpdateWarnings(result);
    writeConfig(result);
    printProviderShow(cliProviderForShow(readConfig(), name));
    if (warnings.length > 0) {
      console.error("\nWarnings:");
      for (const w of warnings) console.error(`  - ${w.field}: ${w.message}`);
    }
    return;
  }

  if (action === "use") {
    if (!name) throw new Error("Usage: originrouter provider use <name> [--agent claude|codex] [--force]");
    // Stage 7.6: --force is silently accepted (no-op) for backward compat
    // with stage-7.5-era scripts. The "warn-but-allow" gate from Stage 7.5
    // is gone — every provider goes through routes now.
    const opts = parseOptionArgs(rest, { booleanFlags: ["--force"] });
    const agent = opts["--agent"] || "claude";
    if (agent !== "claude" && agent !== "codex") {
      throw new Error(`--agent must be 'claude' or 'codex' (got '${agent}')`);
    }
    const providers = config.providers || {};
    const target = providers[name];
    if (!target) throw new Error(`unknown provider '${name}'`);

    if (agent === "claude") {
      // Claude is one grouped routing profile: every slot shares the selected
      // Provider. The four auxiliary families inherit the primary model until
      // the user gives one its own model.
      const { next } = setClaudeRouteFromProvider(config, name);
      writeConfig(next);
      const updated = getRoutes(next);
      console.log("Claude routes updated:");
      for (const slot of ROUTE_DEFS.claude.slots) {
        const entry = updated[slot];
        if (!entry) continue;
        const alias = ROUTE_DEFS.claude.aliases[slot];
        const suffix = slot === "main" ? "" : "  (inherits main)";
        console.log(`  ${slot.padEnd(6)}${alias.padEnd(28)} -> ${entry.provider} / ${entry.model}${suffix}`);
      }
      return;
    }

    // Stage 8.0: codex is route-mode only. `provider use <name> --agent codex`
    // writes routes.codex.main = { provider: name, model: provider.model }.
    // Codex 8.0 has no small/fast slot. Codex never falls back to Claude.
    if (agent === "codex") {
      const model = enabledProviderModelEntries(target)[0]?.id;
      if (!model) throw new Error(`provider '${name}' has no enabled model`);
      const next = setRoute(config, "codex", "main", { provider: name, model });
      writeConfig(next);
      const updated = getAgentRoutes(next, "codex");
      console.log("Codex main route updated:");
      console.log(`  model ${CODEX_MAIN_ALIAS.padEnd(28)} -> ${updated.main.provider} / ${updated.main.model}`);
      console.log("Codex 8.0 has no small/fast slot; Codex does not fall back to Claude.");
      return;
    }
  }

  if (action === "remove") {
    if (!name) throw new Error("Usage: originrouter provider remove <name>");
    const providers = config.providers || {};
    if (!providers[name]) throw new Error(`unknown provider '${name}'`);
    const current = config.currentProvider || {};
    const clearedAgents = Object.entries(current).filter(([, n]) => n === name).map(([agent]) => agent);
    // Stage 8.0: per-agent route cleanup. If the removed provider is the
    // target of any configured route (claude.main, claude.small, codex.main,
    // future slots), clear those slots. The CLI does NOT auto-restart the
    // proxy (matches `route set` / `route clear`).
    const allRoutes = getAllRoutes(config);
    let next = removeProvider(config, name);
    const clearedSlots = [];
    for (const agent of ROUTE_AGENTS) {
      for (const slot of ROUTE_DEFS[agent].slots) {
        if (allRoutes[agent][slot]?.provider === name) {
          next = clearRoute(next, agent, slot);
          clearedSlots.push(`${agent}.${slot}`);
        }
      }
    }
    for (const agent of clearedAgents) next = setCurrentProvider(next, agent, null);
    writeConfig(next);
    const parts = [];
    if (clearedAgents.length) parts.push(`cleared currentProvider for: ${clearedAgents.join(", ")}`);
    if (clearedSlots.length)  parts.push(`cleared routes.${clearedSlots.join(", routes.")}`);
    if (parts.length) console.log(`Removed provider '${name}' (${parts.join("; ")}).`);
    else              console.log(`Removed provider '${name}'.`);
    return;
  }

  throw new Error(`Unknown provider action: ${action}`);
}

/// A manually created Provider always represents this machine's LiteLLM
/// configuration. Cloud and remote records carry account-scoped grants and
/// must be created by the login-backed route selectors below.
function assertManualProviderWriteIsLocalProxy(config, opts, action) {
  const requestedType = opts.type || "proxy";
  if (requestedType === "openai-compatible") {
    throw new Error(
      "type 'openai-compatible' is no longer supported. " +
      "Use --type proxy --litellm-provider custom_openai instead.",
    );
  }
  if (requestedType !== "proxy" && requestedType !== "litellm") {
    throw new Error(
      `provider ${action} only supports local Proxy providers. ` +
      "Use `originrouter route cloud set <agent>.<slot>` for OriginRouter Cloud " +
      "or `originrouter route remote set <agent>.<slot>` for an authorized device.",
    );
  }
  if (opts.auth || opts.deviceId || opts.target) {
    throw new Error(
      "Login-backed provider fields are not accepted here. Use `originrouter route cloud` or `originrouter route remote`.",
    );
  }
  if (action === "update") {
    const current = (config.providers || {})[opts.name];
    if (!current) throw new Error(`unknown provider '${opts.name}'`);
    if (normalizeProviderForRead(current).type !== "proxy") {
      throw new Error(
        `provider '${opts.name}' is login-backed and cannot be edited manually. ` +
        "Choose its model or device through `originrouter route cloud` / `originrouter route remote`.",
      );
    }
  }
}

// ---------- route ----------

function parseRouteTarget(target) {
  if (!target || typeof target !== "string") {
    throw new Error("route target must be '<agent>.<slot>' (e.g. 'claude.main' or 'claude.small')");
  }
  const [agent, slot] = target.split(".");
  if (!ROUTE_AGENTS.includes(agent)) {
    throw new Error(`unknown route agent '${agent}'; must be one of: ${ROUTE_AGENTS.join(", ")}`);
  }
  if (!ROUTE_DEFS[agent].slots.includes(slot)) {
    throw new Error(
      `unknown route slot '${slot}' for agent '${agent}' ` +
      `(allowed: ${ROUTE_DEFS[agent].slots.join(", ")})`,
    );
  }
  return { agent, slot };
}

async function handleRoute(args) {
  const [action, ...rest] = args;

  if (action === "cloud") return handleCloudRouteSource(rest);
  if (action === "remote") return handleRemoteRouteSource(rest);

  const config = readConfig();

  if (!action || action === "list") {
    return printRouteList(config);
  }
  if (action === "show") {
    const agent = rest[0] || "claude";
    return printRouteShow(config, agent);
  }
  if (action === "set") {
    const target = rest[0];
    const opts = parseOptionArgs(rest.slice(1));
    if (!opts["--provider"]) {
      throw new Error("Usage: originrouter route set <agent>.<slot> --provider <name> [--model <model>]");
    }
    if (target === "claude") {
      const mainModel = opts["--main-model"] || opts["--model"];
      if (!mainModel) {
        throw new Error(
          "Usage: originrouter route set claude --provider <name> " +
          "--main-model <model> [--opus <model|inherit>] [--sonnet <model|inherit>] " +
          "[--haiku <model|inherit>] [--fable <model|inherit>]",
        );
      }
      const provider = opts["--provider"];
      const routes = { main: { provider, model: mainModel } };
      // An auxiliary family omitted here — or given the literal `inherit` —
      // follows the primary model. Only an explicit model id is written.
      for (const slot of ROUTE_DEFS.claude.inheritsFromPrimary) {
        const value = opts[`--${slot}`];
        if (value && value !== "inherit") routes[slot] = { provider, model: value };
      }
      const next = replaceAgentRoutes(config, "claude", routes);
      writeConfig(next);
      console.log("Claude routes set.");
      printRouteShow(next, "claude");
      return;
    }
    const { agent, slot } = parseRouteTarget(target);
    const entry = { provider: opts["--provider"] };
    if (opts["--model"]) entry.model = opts["--model"];
    const next = setRoute(config, agent, slot, entry);
    writeConfig(next);
    console.log(`Route ${target} set.`);
    printRouteShow(next, agent);
    return;
  }
  if (action === "clear") {
    const target = rest[0];
    if (!target) throw new Error("Usage: originrouter route clear <agent>.<slot>");
    if (target === "claude") {
      const next = replaceAgentRoutes(config, "claude", {});
      writeConfig(next);
      console.log("Cleared Claude routes. Claude Code will use its environment or Anthropic login.");
      return;
    }
    const { agent, slot } = parseRouteTarget(target);
    const next = clearRoute(config, agent, slot);
    writeConfig(next);
    console.log(`Cleared route ${target}.`);
    return;
  }
  throw new Error(`Unknown route action: ${action}`);
}

async function handleCloudRouteSource(args) {
  const [action, ...rest] = args;
  const stateDir = ensureStateDir();
  const models = await loadCloudModels({ stateDir });

  if (action === "models") {
    printCloudModels(models);
    printStaleCloudRoutes(staleCloudRoutes(readConfig(), models));
    return;
  }
  if (action !== "set") {
    throw new Error(
      "Usage: originrouter route cloud models | set <agent>.<slot> [--model <id>]",
    );
  }

  const target = rest[0];
  const options = parseOptionArgs(rest.slice(1));
  const { agent, slot } = parseRouteTarget(target);
  const selectedModel = await chooseCloudModel(models, options["--model"]);
  const config = readConfig();
  const providers = config.providers || {};
  const existing = Object.values(providers).find(
    (provider) => normalizeProviderForRead(provider).type === "originrouter",
  );
  let next = config;
  let providerName;
  if (existing) {
    providerName = existing.name;
  } else {
    if (providers["originrouter-cloud"]) {
      throw new Error(
        "Provider name 'originrouter-cloud' is reserved for the login-backed Cloud route source.",
      );
    }
    providerName = "originrouter-cloud";
    next = addProvider(next, {
      name: providerName,
      type: "originrouter",
      model: selectedModel.id,
      auth: { type: "oauth" },
    });
  }
  next = setRoute(next, agent, slot, {
    provider: providerName,
    model: selectedModel.id,
  });
  writeConfig(next);
  console.log(`Route ${target} now uses OriginRouter Cloud: ${selectedModel.id}.`);
}

async function handleRemoteRouteSource(args) {
  const [action, ...rest] = args;
  const stateDir = ensureStateDir();
  const allDevices = await loadRemoteCliDevices({
    stateDir,
    env: deviceDirectoryEnvironment(),
  });
  const devices = remoteRouteEligibleDevices(allDevices);

  if (action === "devices") {
    printRemoteCliDevices(devices, console.log, { allDevices });
    return;
  }
  if (action !== "set") {
    throw new Error(
      "Usage: originrouter route remote devices | set <agent>.<slot> [--device <id>] [--model <id>]",
    );
  }

  const target = rest[0];
  const options = parseOptionArgs(rest.slice(1));
  const { agent, slot } = parseRouteTarget(target);
  const device = await chooseRemoteDevice(devices, options["--device"]);
  const selected = await chooseRemoteProvider(device, options["--model"]);
  const selectedModel = selected.provider;
  const config = readConfig();
  const providers = config.providers || {};
  const existing = Object.values(providers).find((provider) =>
    normalizeProviderForRead(provider).type === "remote" &&
      provider.target === "proxy" &&
      provider.deviceId === device.deviceId,
  );
  let next = config;
  let providerName;
  if (existing) {
    providerName = existing.name;
  } else {
    providerName = remoteProviderName(device.deviceId);
    if (providers[providerName]) {
      throw new Error(
        `Provider name '${providerName}' is reserved for remote device '${device.deviceId}'.`,
      );
    }
    next = addProvider(next, {
      name: providerName,
      type: "remote",
      deviceId: device.deviceId,
      target: "proxy",
      auth: { type: "oauth" },
      model: selectedModel,
    });
  }
  next = setRoute(next, agent, slot, {
    provider: providerName,
    model: selectedModel,
  });
  writeConfig(next);
  console.log(`Route ${target} now uses remote CLI device: ${device.deviceName || device.deviceId}.`);
}

async function handleDevices(args) {
  const unsupported = args.filter((item) => item !== "--json");
  if (unsupported.length > 0) {
    throw new Error("Usage: originrouter devices [--json]");
  }
  const devices = await loadCliDeviceDirectory({
    stateDir: ensureStateDir(),
    env: deviceDirectoryEnvironment(),
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(devices, null, 2));
    return;
  }
  printCliDevices(devices);
}

function deviceDirectoryEnvironment() {
  if (process.env.ORIGINROUTER_CONTROL_BASE_URL || process.env.ORIGINROUTER_API_BASE_URL) {
    return process.env;
  }
  const relayUrl = readDaemonState()?.relayUrl;
  return {
    ...process.env,
    ORIGINROUTER_CONTROL_BASE_URL:
      typeof relayUrl === "string" && relayUrl.trim()
        ? relayUrl.trim()
        : DEFAULT_ORIGINROUTER_CONTROL_BASE_URL,
  };
}

// ---------- proxy ----------

async function handleProxy(args) {
  const [action, ...rest] = args;
  const opts = parseOptionArgs(rest);
  const stateDir = ensureStateDir();
  const proxy = new ProxyManager({ stateDir });

  if (!action || action === "status") {
    const s = await proxy.status();
    if (s.state === "not-installed") {
      console.log("not-installed. Run `originrouter proxy install`.");
      process.exitCode = 1;
      return;
    }
    if (s.state === "stopped") {
      console.log(`stopped. provider=${s.currentProvider ?? "-"}, version=${s.version ?? "-"}.`);
      return;
    }
    console.log(
      `running. port=${s.port}, pid=${s.pid}, provider=${s.currentProvider}, version=${s.version}, startedAt=${s.startedAt}.`,
    );
    return;
  }

  if (action === "install") {
    const { ensureManagedPython } = await import("./runtime/managedPython.js");
    const version = opts["--version"] || LITELLM_VERSION;
    try {
      const py = await ensureManagedPython(stateDir);
      process.stdout.write(`[proxy] managed Python ${py.version} ready at ${py.path}\n`);
      process.stdout.write(`[proxy] ensuring venv at ~/.originrouter/runtimes/litellm/${version}/venv ...\n`);
      const managedProxy = new ProxyManager({ stateDir, pythonCommand: py.path });
      const result = await managedProxy.install({ version });
      process.stdout.write(`[proxy] installed. python=${result.pythonPath}\n`);
    } catch (err) {
      console.error(`[proxy] install failed: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (action === "start" || action === "restart" || action === "switch") {
    const providerName = opts["--provider"];
    const portArg = opts["--port"];
    const port = portArg != null ? Number.parseInt(portArg, 10) : undefined;

    // Stage 7.5: mode dispatch.
    //   --provider X  ->  legacy provider-mode boot (debug)
    //   no --provider ->  routes mode (default; reads routes.claude)
    let mode = providerName ? "provider" : "route";

    // `switch` is an alias for `restart` in routes mode.
    if (action === "switch") {
      mode = "route";
    }

    if (mode === "provider" && !providerName) {
      // Defensive: the dispatch above guarantees this branch is unreachable,
      // but keep the guard so a future refactor doesn't regress.
      console.error("Usage: originrouter proxy start --provider <name> --port <p>");
      process.exitCode = 1;
      return;
    }
    if (port != null && (!Number.isFinite(port) || port < 1024 || port > 65535)) {
      console.error("--port must be an integer in [1024, 65535]");
      process.exitCode = 1;
      return;
    }
    if (action === "start" && port == null) {
      console.error("Usage: originrouter proxy start --port <p>  (route mode; reads routes.claude)");
      console.error("       originrouter proxy start --provider <name> --port <p>  (legacy / debug)");
      process.exitCode = 1;
      return;
    }
    if (action === "restart" && port == null) {
      // Reuse the running port when the proxy is already running.
      const cur = await proxy.status();
      if (cur.state === "running" && cur.port) {
        try {
          const result = await proxy.restart({ mode, providerName, port: cur.port });
          if (!result.ok) {
            console.error(`[proxy] restart failed: ${result.error}`);
            process.exitCode = 1;
            return;
          }
          console.log(`[proxy] restarted. port=${result.port}, pid=${result.pid}, mode=${result.mode || "provider"}`);
        } catch (err) {
          console.error(`[proxy] restart failed: ${err.message}`);
          process.exitCode = 1;
        }
        return;
      }
      console.error("Usage: originrouter proxy restart --port <p>  (proxy is stopped; explicit port required)");
      process.exitCode = 1;
      return;
    }

    const fn = action === "start" ? proxy.start.bind(proxy) : (action === "switch" ? proxy.restart.bind(proxy) : proxy.restart.bind(proxy));
    try {
      const result = await fn({ providerName, mode, port });
      if (!result.ok) {
        console.error(`[proxy] ${action} failed: ${result.error}`);
        process.exitCode = 1;
        return;
      }
      const modeLabel = result.mode || (providerName ? "provider" : "route");
      const providerLabel = providerName || (mode === "route" ? "routes" : "-");
      console.log(`[proxy] ${action === "start" ? "started" : (action === "switch" ? "switched" : "restarted")}. port=${result.port}, pid=${result.pid}, mode=${modeLabel}, ${mode === "route" ? "routes" : "provider"}Hash/Name=${providerLabel}`);
    } catch (err) {
      console.error(`[proxy] ${action} failed: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (action === "stop") {
    try {
      const result = await proxy.stop();
      process.stdout.write(`[proxy] stopped.\n`);
    } catch (err) {
      console.error(`[proxy] stop failed: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown proxy action: ${action}`);
}

// ---------- token (Stage 6) ----------

// Builds the canonical Local API URL. Reads the daemon port from
// daemon.state.json; falls back to the configured local-port flag if the
// daemon isn't running yet (e.g. immediately after `token rotate` while
// the user is about to (re)start the daemon).
// `addProvider` / `applyProviderUpdate` from providers.js own validation.
// These wrappers only adapt the CLI flag shape (strings + naming) into a
// structured payload, picking the add-vs-update variant.
//
// Stage 7.7: only include a key when its source option was explicitly set
// (not undefined / not empty string). Otherwise applyProviderUpdate's strict
// unknown-field check would reject the patch.
function flagsToProviderPayload(opts) {
  const out = {};
  const keys = [
    "name", "type", "litellmProvider",
    "baseUrl", "apiKey", "authToken", "organization",
    "model", "apiVersion",
    "awsRegion", "awsAccessKeyId", "awsSecretAccessKey",
    "awsSessionToken", "awsProfileName",
    "awsBedrockRuntimeEndpoint", "awsRoleName", "awsSessionName",
    "awsWebIdentityToken", "awsStsEndpoint",
    "sagemakerBaseUrl",
    "vertexProject", "vertexLocation", "vertexCredentials",
    "googleApplicationCredentials", "azureAdToken", "hfToken",
    // Stage 9.0: originrouter / remote shape.
    "auth", "deviceId", "target", "engine",
  ];
  for (const k of keys) {
    if (opts[k] !== undefined && opts[k] !== "") out[k] = opts[k];
  }
  return out;
}

function addProviderFromFlags(config, opts) {
  return addProvider(config, flagsToProviderPayload(opts));
}

function updateProviderFromFlags(config, name, opts) {
  const payload = flagsToProviderPayload({ ...opts, name });
  // For update, all fields except name are patch fields. The provider
  // record is preserved for any field not in the patch.
  const { name: _ignored, ...patch } = payload;
  return applyProviderUpdate(config, name, patch);
}

// ---------- env print ----------

// Derived from the single list the launchers pin, so this report cannot drift
// out of sync with what a session actually overrides. It previously named five
// keys by hand and therefore never inspected CLAUDE_CODE_SUBAGENT_MODEL or the
// ANTHROPIC_DEFAULT_*_MODEL family — the keys a stale settings file is most
// likely to hold.
const ANTHROPIC_ENV_VARS = CLAUDE_TRANSPORT_ENV_KEYS;
// Stage 9.1B: Codex uses OPENAI_* env vars, not ANTHROPIC_*.
const OPENAI_ENV_VARS    = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"];
function envVarsFor(agent) {
  return agent === "codex" ? OPENAI_ENV_VARS : ANTHROPIC_ENV_VARS;
}

// Claude Code merges its own settings files *above* the subprocess environment,
// so "System env" alone cannot explain what a session will really see: a
// ~/.claude/settings.json env block outranks it. Reporting only process.env
// made this report state "(unset)" for the very keys that were overriding the
// resolved route. Sessions pin those keys through the --settings (flagSettings)
// layer, which outranks every filesystem settings layer except enterprise
// managed settings.
export function claudeSettingsLayerReport(agent, providerResult, cwd = process.cwd(), { contextEnv = null } = {}) {
  if (agent !== "claude") return [];
  const override = buildClaudeSettingsOverride(providerResult, { contextEnv });
  const layers = readClaudeForeignSettings(cwd);
  if (layers.length === 0) return [];
  const checkedKeys = [...CLAUDE_TRANSPORT_ENV_KEYS, ...CLAUDE_CONTEXT_ENV_KEYS];

  const lines = ["\nClaude settings files (merged above the process environment):"];
  for (const layer of layers) {
    const layerEnv = layer.settings.env && typeof layer.settings.env === "object"
      ? layer.settings.env
      : {};
    // Transport and managed context keys are what OriginRouter pins.
    const envKeys = checkedKeys.filter((key) =>
      Object.prototype.hasOwnProperty.call(layerEnv, key));
    const credentialFields = CLAUDE_CREDENTIAL_SETTINGS_FIELDS.filter((field) =>
      typeof layer.settings[field] === "string" && layer.settings[field].length > 0);
    // `model` is a settings field in its own right, separate from
    // ANTHROPIC_MODEL. Measured against Claude Code 2.1.283: an
    // ANTHROPIC_MODEL pinned in the flagSettings env beats a `model` field in
    // a lower layer, so it is reported for completeness rather than as a
    // problem — but a reader needs to know it is there.
    const hasModelField = typeof layer.settings.model === "string"
      && layer.settings.model.length > 0;
    if (envKeys.length === 0 && credentialFields.length === 0 && !hasModelField) continue;

    lines.push(`  ${layer.source}`);
    // Key names only, never values: these files hold live credentials. The
    // model name is not a secret, so it is shown.
    if (envKeys.length > 0) lines.push(`    env: ${envKeys.join(", ")}`);
    if (credentialFields.length > 0) lines.push(`    ${credentialFields.join(", ")}`);
    if (hasModelField) lines.push(`    model: ${layer.settings.model}`);
    const hasContextOverride = Boolean(contextEnv && envKeys.some((key) =>
      Object.prototype.hasOwnProperty.call(contextEnv, key)));
    if (layer.outranksUs) {
      lines.push("    -> enterprise-managed: outranks OriginRouter, these values win");
    } else if (override || hasContextOverride) {
      lines.push("    -> overridden by OriginRouter at launch");
    } else {
      // No route resolved, so nothing is pinned and this file decides.
      lines.push("    -> in effect (no OriginRouter route to override it)");
    }
  }
  // Every layer set only unrelated keys: say so rather than printing a bare header.
  if (lines.length === 1) return [];
  return lines;
}

async function handleEnvPrint(args) {
  // `env print` has its own positional subcommand; don't run args through
  // parseOptionArgs which expects `--flag value` pairs exclusively.
  const [subcommand, ...flagArgs] = args;
  if (subcommand !== "print") {
    throw new Error("Usage: originrouter env print [--agent claude|codex]");
  }
  const opts = parseOptionArgs(flagArgs);
  const agent = opts["--agent"] || "claude";
  // Stage 7.6: --provider is deprecated for claude. We still print a route
  // table for human readability and then call buildAgentProviderEnv (which
  // ignores the flag for claude).
  const flagName = opts["--provider"] || null;
  const config = readConfig();

  if (agent === "claude") {
    // Print the route table (the new source of truth for claude).
    const routes = getRoutes(config);
    const eff = effectiveRoutes(routes);
    console.log("Claude routes:");
    const hasAnyRoute = ROUTE_DEFS.claude.slots.some((slot) => eff[slot]);
    for (const slot of ROUTE_DEFS.claude.slots) {
      const entry = eff[slot];
      if (!entry) continue;
      const alias = ROUTE_DEFS.claude.aliases[slot];
      const marker = slot === ROUTE_DEFS.claude.primarySlot ? "model" : slot.padEnd(5);
      const suffix = entry._fallback ? "  (inherits main)" : "";
      console.log(`  ${marker} ${alias.padEnd(28)} -> ${entry.provider} / ${entry.model}${suffix}`);
    }
    if (!hasAnyRoute) console.log("  (no routes — run `originrouter route set claude.main --provider <name> --model <model>`)");
    if (flagName) {
      console.log(`\nNote: --provider ${flagName} is deprecated for claude. Routes are the source of truth.`);
    }
  } else if (agent === "codex") {
    // Stage 8.0: codex is route-mode only. No legacy currentProvider lookup.
    const codexRoutes = getAgentRoutes(config, "codex");
    console.log("Codex routes:");
    if (codexRoutes.main) {
      console.log(`  model ${CODEX_MAIN_ALIAS.padEnd(28)} -> ${codexRoutes.main.provider} / ${codexRoutes.main.model}`);
      console.log("  (Codex 8.0 has no small/fast slot; Codex does not fall back to Claude.)");
    } else {
      console.log("  (unset — existing Codex login and environment are preserved)");
    }
    if (flagName) {
      console.log(`\nNote: --provider ${flagName} is deprecated for codex in Stage 8.0. Routes are the source of truth.`);
    }
  } else {
    throw new Error(`--agent must be 'claude' or 'codex' (got '${agent}')`);
  }

  let providerResult = null;
  let providerError = null;
  // Stage 9.2: when the resolved route is type=remote, target=proxy,
  // env print starts a temporary RemoteCodingProxyManager in this
  // process so the printed ANTHROPIC_BASE_URL / OPENAI_BASE_URL shows
  // the real ephemeral port the runtime would use. The manager is
  // torn down before this function returns. This matches the
  // `localAgentSession.js` lifecycle exactly so the env print and
  // the runtime see the same `Source: remote-coding` and the same port.
  let remoteCodingProxyManager = null;
  let remoteCodingStatus = staticProxyStatusFn(NOOP_REMOTE_CODING_SNAPSHOT);
  if (willRouteRemoteCoding(config, agent)) {
    try {
      const stateDir = (() => {
        try { return ensureStateDir(); }
        catch { return null; }
      })();
      const device = (() => {
        try { return ensureDevice(); }
        catch { return { deviceId: DEFAULT_DEVICE_ID }; }
      })();
      const relayUrl = currentControlUrl(process.env.ORIGINROUTER_RELAY || DEFAULT_RELAY_URL);
      if (stateDir) {
        remoteCodingProxyManager = new RemoteCodingProxyManager({
          stateDir,
          relayUrl,
          deviceId: device.deviceId,
          targetDeviceId: remoteCodingRouteTarget(config, agent),
        });
        const startResult = await remoteCodingProxyManager.start();
        if (startResult.ok) {
          const snap = await snapshotRemoteCodingStatus(remoteCodingProxyManager);
          remoteCodingStatus = staticProxyStatusFn(snap);
        } else {
          remoteCodingProxyManager = null;
        }
      }
    } catch (err) {
      // Best-effort: if we can't start the manager, the env builder
      // will throw PROVIDER_UNSUPPORTED with a clear message, which
      // the existing error path below handles.
      if (remoteCodingProxyManager) {
        try { await remoteCodingProxyManager.stop(); } catch {}
        remoteCodingProxyManager = null;
      }
    }
  }
  try {
    providerResult = await buildAgentProviderEnv(agent, config, {
      provider: flagName,
      proxyStatus: staticProxyStatusFn(readLocalProxySnapshot()),
      remoteCodingStatus,
    });
  } catch (err) {
    providerError = err;
  } finally {
    if (remoteCodingProxyManager) {
      try { await remoteCodingProxyManager.stop(); } catch {}
      remoteCodingProxyManager = null;
    }
  }
  const providerEnv = { ...(providerResult?.env || {}) };
  let claudeContextEnv = null;
  if (agent === "claude" && !providerError) {
    let catalogue = [];
    if (providerResult?.source === "originrouter-coding") {
      try {
        catalogue = await loadEffortCatalogue({ stateDir: getStateDir() });
      } catch {
        catalogue = [];
      }
    }
    claudeContextEnv = resolveClaudeContextEnv({
      config,
      providerResult: providerResult || {},
      catalogue,
    });
    Object.assign(providerEnv, claudeContextEnv);
  }
  if (providerResult?.source === "originrouter-coding") {
    if (agent === "claude") {
      providerEnv.ANTHROPIC_API_KEY = "";
      providerEnv.ANTHROPIC_BASE_URL = "http://127.0.0.1:<session-port>/coding";
      providerEnv.ANTHROPIC_AUTH_TOKEN = "or_local_<session-capability>";
    } else {
      providerEnv.OPENAI_BASE_URL = "http://127.0.0.1:<session-port>/coding/v1";
      providerEnv.OPENAI_API_KEY = "or_local_<session-capability>";
    }
  }

  // Stage 9.1B: print `Source: <transport>` on success only. On failure
  // there is no source to advertise — skip the line. The "Effective env"
  // header is always printed (current behavior preserved), with the
  // agent name interpolated so codex output does not lie about "claude".
  if (providerResult?.source) {
    console.log(`\nSource: ${providerResult.source}`);
  }
  // One-shot advisory for the only behavioural regression of the slot change:
  // a legacy claude.small (formerly a cheap fast model) is dropped, so the
  // Haiku family now follows the primary model. Never persisted.
  const routesWarning = agent === "claude" ? claudeRoutesMigrationWarning(config) : null;
  if (routesWarning) console.log(`\nWarning: ${routesWarning}`);

  console.log(`\nEffective env (what ${agent} will see):`);
  const providerKeys = Object.keys(providerEnv);
  if (providerKeys.length === 0) {
    if (providerError) {
      console.log(`  ${providerError.message}`);
      process.exitCode = 1;
    } else {
      console.log("  (none — no provider selected; system env applies)");
    }
  } else {
    for (const key of providerKeys) {
      console.log(`  ${key}=${formatEnvValue(key, providerEnv[key])}`);
    }
  }

  console.log("\nSystem env (overridden by providerEnv when both present):");
  for (const key of envVarsFor(agent)) {
    const inProvider = Object.prototype.hasOwnProperty.call(providerEnv, key);
    const sysVal = process.env[key];
    if (inProvider) {
      console.log(`  ${key}  ...overridden by provider (system value was ${sysVal ? formatEnvValue(key, sysVal) : "(unset)"})`);
    } else if (sysVal) {
      console.log(`  ${key}=${formatEnvValue(key, sysVal)}`);
    } else {
      console.log(`  ${key}  (unset)`);
    }
  }

  // The section above reports only the process environment. Claude Code's own
  // settings files sit above it, so without this the report can say "(unset)"
  // for a key a settings file is actively forcing.
  for (const line of claudeSettingsLayerReport(agent, providerResult, process.cwd(), { contextEnv: claudeContextEnv })) {
    console.log(line);
  }
}

// Only API keys are sensitive; model names and base URLs are shown in full.
// Stage 9.1B: also mask OPENAI_API_KEY (Codex direct branch).
function formatEnvValue(key, value) {
  if (key === "ANTHROPIC_API_KEY" || key === "ANTHROPIC_AUTH_TOKEN" || key === "OPENAI_API_KEY") return maskSecret(value, true);
  return value;
}

// ---------- doctor (extended) ----------

async function printDoctor(args = []) {
  if (args[0] === "provider") {
    const name = args[1];
    if (!name) throw new Error("Usage: originrouter doctor provider <name>");
    const config = readConfig();
    const provider = (config.providers || {})[name];
    if (!provider) {
      console.log(`Doctor provider: '${name}' not found.`);
      process.exitCode = 1;
      return;
    }
    const result = doctorProvider(provider);
    console.log(`Doctor provider '${name}':`);
    if (result.ok) {
      console.log("  ok: true");
    } else {
      console.log("  ok: false");
      for (const e of result.errors) console.log(`  error:   ${e}`);
      process.exitCode = 1;
    }
    for (const w of result.warnings) console.log(`  warning: ${w}`);
    return;
  }

  const [claude, codex, nodePty, claudeSdk, tmux] = await Promise.all([
    detectCliAvailability("claude"),
    detectCliAvailability("codex"),
    detectNodePtyAvailability(),
    detectClaudeAgentSdkAvailability(),
    detectTmuxAvailability(),
  ]);

  console.log("OriginRouter doctor");
  console.log(`  claude:   ${claude.available ? claude.version || "found" : "not found"}`);
  console.log(`  codex:    ${codex.available ? codex.version || "found" : "not found"}`);
  console.log(`  node-pty: ${nodePty.available ? "available" : "not installed"}`);
  console.log(`  claude-agent-sdk: ${claudeSdk.available ? "available" : "not installed"}`);
  console.log(`  tmux:     ${tmux.available ? tmux.version || "found" : "not found"}`);
  printClaudeConfig(readConfig());
  const config = readConfig();
  const cur = config.currentProvider || {};
  if (cur.claude) console.log(`Default provider (claude): ${cur.claude}`);
  const routesWarning = claudeRoutesMigrationWarning(config);
  if (routesWarning) console.log(`  warning: ${routesWarning}`);

  // Stage 9.8: 接入 auth / relay / connectivity 检查。
  // 不打印 banner 重复（已经在文件顶部），只追加新 section。
  console.log("");
  let checks;
  try {
    checks = await runDoctor({ config });
  } catch (err) {
    console.log(`  ! connectivity check failed: ${err.message || err}`);
    process.exitCode = 1;
    return;
  }
  const verdict = printDoctorResults(checks, { skipBanner: true });
  if (verdict === "fail") {
    process.exitCode = 1;
  }
}

export async function main(argv) {
  const [command, ...args] = argv;
  if (command === "daemon-supervisor") {
    process.exitCode = await runWindowsDaemonSupervisor(args);
    return;
  }
  const daemonAction = command === "daemon" ? daemonServiceAction(args) : null;
  if (command === "setup" || daemonAction) {
    assertNotRunningUnderSudo({ command: argv.join(" ") });
  }

  // Every control-plane and relay request this process makes goes out
  // through this `fetch`, so putting the proof wrapper here covers the
  // call sites that do not know DPoP exists. It changes a request only
  // when this device has registered a key for the deployment it is going
  // to; everything else goes out exactly as it was written.
  if (command !== "daemon" || daemonAction) installDpopFetch({ stateDir: getStateDir() });

  if (!command) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      handleStartupUpdate();
      await handleAgentWorkspaceCommand([]);
    }
    else printSummaryHelp();
    return;
  }

  if (command === "--help" || command === "-h") {
    printSummaryHelp();
    return;
  }

  if ([
    "-c", "--coordinator", "-m", "--mode", "--team",
    "--detach", "--json", "--no-wait", "--plain", "--raw", "--review",
    "--verbose", "--yes", "--timeout",
  ].some((option) => (
    command === option || command.startsWith(`${option}=`)
  ))) {
    await handleAgentWorkspaceCommand([command, ...args]);
    return;
  }

  if (command === "help") {
    args[0] === "all" ? printHelp() : printSummaryHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return;
  }

  if (command === "__complete") {
    console.log(formatCompletionOutput(args));
    return;
  }

  if (command === "completion") {
    handleCompletionCommand(args);
    return;
  }

  // Seed the Cloud defaults once for a fresh CLI state. It is a strict no-op
  // once config.json has a route table, so later logins and upgrades never
  // revisit a person's route choices. The models are the catalogue's answer
  // for this account — a free account gets the models its requests really
  // run — so the seeding waits for it; the catalogue is asked only when
  // there is something to write.
  //
  // Service management commands must stay local and fast, and the foreground
  // daemon must bind its Local API immediately rather than blocking startup on
  // a 30-40s cloud token/catalogue round trip when offline or behind a proxy.
  const isForegroundDaemon = command === "daemon" && !daemonAction;
  const skipCloudRouteSeeding = command === "service" || command === "services" || command === "daemon-port"
    || command === "update" || command === "upgrade" || daemonAction;
  if (!isForegroundDaemon && !skipCloudRouteSeeding) {
    try {
      await initializeDefaultCloudRoutes({ stateDir: ensureStateDir() });
    } catch {
      // A route table that cannot be seeded is not a reason to fail the
      // command the person actually ran.
    }
  }

  if (command === "status") {
    const stateDir = ensureStateDir();
    const device = readDevice();
    console.log("originrouter-cli is installed.");
    console.log(`State dir: ${stateDir}`);
    console.log(`Default relay: ${DEFAULT_RELAY_URL}`);
    console.log(`Default device: ${device?.deviceId || DEFAULT_DEVICE_ID}`);
    console.log(`Default executor: ${DEFAULT_EXECUTOR}`);
    return;
  }

  if (command === "update" || command === "upgrade") {
    await handleUpdateCommand(args);
    return;
  }

  if (command === "doctor") {
    await printDoctor(args);
    return;
  }

  if (command === "setup") {
    await handleSetupCommand(args);
    return;
  }

  if (command === "sessions") {
    const catalog = new AgentCatalog({ stateDir: ensureStateDir() });
    let records;
    try {
      records = readSessions().filter((row) => !catalog.isDeletedIdentity(row));
    } finally { catalog.close(); }
    if (args.includes("--json")) {
      console.log(JSON.stringify(records, null, 2));
    } else {
      printSessions(records);
    }
    return;
  }

  if (command === "env") {
    handleEnvPrint(args);
    return;
  }

  if (command === "devices") {
    await handleDevices(args);
    return;
  }

  if (command === "provider") {
    handleProvider(args);
    return;
  }

  if (command === "route") {
    await handleRoute(args);
    return;
  }

  if (command === "remote") {
    await handleRemoteCommand(args);
    return;
  }

  if (command === "proxy") {
    await handleProxy(args);
    return;
  }

  if (command === "compatibility") {
    await handleCompatibility(args);
    return;
  }

  if (command === "config") {
    handleConfig(args);
    return;
  }

  if (command === "agent") {
    await handleAgentSettings(args);
    return;
  }

  if (command === "history") {
    await handleHistoryCommand(args);
    return;
  }

  if (command === "collaboration" || command === "collaborate") {
    await handleCollaborationCommand(command === "collaborate" ? ["create", ...args] : args);
    return;
  }

  if (command === "claude-config") {
    handleClaudeConfig(args);
    return;
  }

  if (command === "daemon") {
    // The daemon is managed by launchd (macOS), systemd (Linux) or a scheduled
    // task (Windows) once `service install` has run — and those supervisors
    // restart it on exit. Starting a second instance therefore cannot replace
    // the running one: it just fails to bind the API port, drifts to the next
    // free one and stays alive printing nothing. Delegating these verbs to the
    // service manager is what actually stops and replaces the process.
    if (daemonAction) {
      await handleServiceCommand([
        daemonAction,
        ...args.filter((arg) => arg !== daemonAction),
      ]);
      return;
    }
    // Everything below is a foreground daemon. It is a real command — it is how
    // `--relay` / `--device` / `--local-port` are passed for one run, and it is
    // what the service supervisor executes — so it must not be blocked outright.
    // Only a *second* daemon beside a live one is refused: that one cannot take
    // over, it just drifts to a free port and rewrites the port App pairing
    // reads, while the terminal looks hung.
    //
    // Keyed on the recorded daemon being alive, not on a service being installed:
    // the supervisor may be between restarts, and refusing then would leave the
    // machine waiting on launchd instead of starting.
    const homeIndex = args.indexOf("--originrouter-service-home");
    if (homeIndex >= 0) {
      const stateDir = args[homeIndex + 1];
      if (!stateDir || stateDir.startsWith("--")) throw new Error("Missing value for --originrouter-service-home");
      process.env.ORIGINROUTER_HOME = stateDir;
    }
    assertNoRunningDaemon();
    await startDaemon(args);
    return;
  }

  if (command === "daemon-port") {
    ensureStateDir();
    const state = readDaemonState();
    if (!state || !state.localApiPort) {
      console.error("No running daemon found (no localApiPort in ~/.originrouter/daemon.state.json).");
      console.error(`Hint: run \`originrouter daemon\` in another terminal.`);
      process.exitCode = 1;
      return;
    }
    const host = loopbackDialHost(state.localApiBindAddress || DEFAULT_BIND_ADDRESS);
    const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    console.log(`http://${urlHost}:${state.localApiPort}`);
    return;
  }

  if (command === "service" || command === "services") {
    await handleServiceCommand(args);
    return;
  }

  if (command === "token") {
    handleTokenCommand(args);
    return;
  }

  if (command === "local") {
    const [sub, action] = args;
    if (sub === "key" || sub === "token") {
      handleTokenCommand([action].filter(Boolean));
      return;
    }
    if (sub === "config") {
      handleLocalConfigCommand(args.slice(1));
      return;
    }
    if (sub === "api") {
      await handleLocalApiCommand(args.slice(1));
      return;
    }
    throw new Error(
      "Usage: originrouter local {key|token} show|rotate | " +
      "originrouter local config show|set | " +
      "originrouter local api status|pair|set-host <addr>|set-port <int>",
    );
  }

  if (command === "run") {
    const runArgs = parseRunArgs(args);
    runCommand(runArgs[0], runArgs.slice(1));
    return;
  }

  if (command === "login") {
    if (args[0] === "status") {
      await handleAuthCommand(["status"]);
      return;
    }
    await handleLogin(args);
    return;
  }

  if (command === "logout") {
    await handleLogout(args);
    return;
  }

  if (command === "auth") {
    await handleAuthCommand(args);
    return;
  }

  if (command === "security") {
    await handleSecurityCommand(args);
    return;
  }

  if (command === "agent-mcp-server") {
    await runAgentGatewayMcpServer(args);
    return;
  }

  if (command === "agy-hooks" || command === "agy-integration") {
    if (!["install", "uninstall"].includes(args[0])) throw new Error(`Use originrouter ${command} install|uninstall`);
    const { configureAgyHooks } = await import('./adapters/agy/hookSettings.js');
    const result = await configureAgyHooks({ remove: args[0] === "uninstall" });
    console.log(`${result.changed ? 'Updated' : 'Unchanged'}: ${result.path}`);
    if (command === "agy-integration") {
      const { configureAgyDeviceMcp } = await import('./adapters/agy/mcpSettings.js');
      const mcp = await configureAgyDeviceMcp({ remove: args[0] === 'uninstall', keepForwarder: args[0] !== 'uninstall' });
      console.log(`OriginRouter MCP integration: ${mcp.path}`);
    }
    return;
  }
  const agentCommand = resolveAgentCommand(command, args);
  if (agentCommand) {
    // Keep update output out of headless sessions and wrappers.
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    handleStartupUpdate({ interactivePrompt: interactive });
    if (agentCommand.runtime === 'agy-acp') {
      await runLocalAgentSession('agy', [...agentCommand.args, '--native-config'], { runtime: 'agy-acp' });
      return;
    }
    if (agentCommand.runtime === "agy-native") {
      await runAgyNativeSession(agentCommand.args);
      return;
    }
    if (agentCommand.runtime === "claude-sdk") {
      await runClaudeSdkSession(agentCommand.args);
      return;
    }
    if (agentCommand.runtime === "codex-app-server") {
      await runCodexAppServerSession(agentCommand.args);
      return;
    }
    if (agentCommand.runtime === "native-pty") {
      await runLocalAgentSession(agentCommand.agent, agentCommand.args);
      return;
    }
  }
  handleStartupUpdate({ interactivePrompt: false });
  await handleAgentWorkspaceCommand([command, ...args]);
}

function _parseFlag(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${name}` && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`--${name}=`)) return args[i].slice(name.length + 3);
  }
  return undefined;
}
