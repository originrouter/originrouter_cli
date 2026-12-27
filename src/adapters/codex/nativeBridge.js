import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer, WebSocket } from "ws";
import { runCapture } from "../../utils/detect.js";
import { spawnCommand } from "../../utils/spawn.js";
import {
  assertSupportedCodexApprovalPolicy,
  codexApprovalExpiresAt,
  codexThreadPermissionPin,
  codexTurnPermissionPin,
} from "../../runtime/codexAppServerPrimitives.js";
import { codexInteraction } from "../../runtime/codexInteraction.js";

const tokenEnv = "ORIGINROUTER_CODEX_TUI_TOKEN";
const localCommands = new Set(("agents exec e review login logout mcp plugin app-server remote-control app completion update doctor " +
  "sandbox debug apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive cloud exec-server features help").split(" "));
const threadMethods = new Set(["thread/start", "thread/resume", "thread/fork"]);
const turnSettingsMethods = new Set(["turn/start", "thread/settings/update"]);
const approvalConfig = /^\s*(["']?)(?:approval_policy|approvals_reviewer|sandbox_mode)\1\s*=/;
const readOnlyConfig = /^\s*(?:sandbox_mode|"sandbox_mode"|'sandbox_mode')\s*=\s*(?:read-only|"read-only"|'read-only')\s*(?:#.*)?$/;

export function clampCodexBridgePermission(method, params, { strictSandbox = false } = {}) {
  if (threadMethods.has(method)) {
    const sandbox = strictSandbox || params?.sandbox === "read-only" ? "read-only" : "workspace-write";
    return { ...params, ...codexThreadPermissionPin(), sandbox };
  }
  if (turnSettingsMethods.has(method)) {
    const pin = codexTurnPermissionPin();
    if (params?.sandboxPolicy?.type === "readOnly") pin.sandboxPolicy = params.sandboxPolicy;
    else if (strictSandbox) pin.sandboxPolicy = { type: "readOnly" };
    return { ...params, ...pin };
  }
  return params;
}

// Forward server-owned configuration at server startup. Preserve CLI invocations
// that require a local-only feature or a different transport on their native path.
export function codexBridgeArgs(args, cwd) {
  assertSupportedCodexApprovalPolicy(args);
  const config = [], tui = [];
  let serverCwd = cwd;
  let hasCwd = false, positional = false, strictSandbox = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { tui.push(...args.slice(i)); break; }
    const [key] = arg.split("=");
    if (["--help", "-h", "-V", "--version", "--remote", "--remote-auth-token-env", "--no-daemon",
      "--add-dir", "--worktree", "--oss", "--local-provider", "-p", "--profile"].includes(key)) return null;
    if (["-c", "--config", "--enable", "--disable"].includes(key)) {
      const value = arg.includes("=") && key !== arg ? arg.slice(key.length + 1) : args[++i];
      if (!value || /^\s*sandbox_workspace_write(?:\.writable_roots)?\s*=/.test(value)) return null;
      if (["-c", "--config"].includes(key) && approvalConfig.test(value)) {
        strictSandbox ||= readOnlyConfig.test(value);
        continue;
      }
      config.push(key, value);
      tui.push(key, value);
      continue;
    }
    if (key === "--strict-config" || key === "--search") {
      if (key === "--strict-config") config.push(key);
      else config.push("-c", 'web_search="live"');
      tui.push(arg);
      continue;
    }
    if (["-m", "--model", "-C", "--cd", "-a", "--ask-for-approval", "-s", "--sandbox", "-i", "--image"].includes(key)) {
      const value = arg.includes("=") ? arg.slice(key.length + 1) : args[++i];
      if (!value) return null;
      if (["-C", "--cd"].includes(key)) {
        hasCwd = true;
        serverCwd = resolve(cwd, value);
        tui.push(key, serverCwd);
        continue;
      }
      if (["-s", "--sandbox", "-a", "--ask-for-approval"].includes(key)) {
        strictSandbox ||= ["-s", "--sandbox"].includes(key) && value === "read-only";
        continue;
      }
      if (["-m", "--model"].includes(key)) config.push("-c", `model=${JSON.stringify(value)}`);
      if (arg.includes("=")) tui.push(arg);
      else tui.push(key, value);
      continue;
    }
    // Unknown or compact flag forms belong to the installed CLI. Guessing their
    // arity could send a prompt or a client-only option to the wrong process.
    if (arg.startsWith("-") && !["--no-alt-screen", "--last", "--all"].includes(arg)) return null;
    if (!positional && !arg.startsWith("-")) {
      if (localCommands.has(arg)) return null;
      positional = true;
    }
    tui.push(arg);
  }
  const pins = [
    "-c", 'approval_policy="on-request"',
    "-c", 'approvals_reviewer="user"',
    "-c", `sandbox_mode=${strictSandbox ? '"read-only"' : '"workspace-write"'}`,
  ];
  // Codex's remote resume rejects client-side permission flags. The local
  // server and the five setting-bearing frames carry the permissions.
  return { config: [...config, ...pins], serverCwd, strictSandbox, tui: [...(hasCwd ? [] : ["-C", cwd]), ...tui] };
}

export async function startCodexNativeBridge({
  launch, cwd, env, sessionId, interactions, resolveInteraction, onAutoResolved,
  extraServerConfigArgs = [], appendedDeveloperInstructions = "", onSettingsUpdated,
  onThread, onThreadStatus, onTurn, onTurnRequest, onReply, onCompactRequest, onCompactItem, onFileChange,
  probe = runCapture, spawnServer = spawnCommand,
}) {
  const args = codexBridgeArgs(launch.args, cwd);
  if (!args) return null;
  const help = await probe("codex", ["--help"]);
  if (!help.ok || !help.output.includes("--remote-auth-token-env")) return null;

  // The socket belongs exclusively to this TUI. The bearer is passed only in
  // its environment, never in argv, App metadata or the tool-running server.
  const token = randomBytes(32).toString("hex");
  let attached = false;
  const endpoint = new WebSocketServer({
    host: "127.0.0.1", port: 0,
    verifyClient: ({ req }) => !attached && req.headers.authorization === `Bearer ${token}`,
  });
  try {
    await once(endpoint, "listening");
  } catch (error) {
    process.stderr.write(`[originrouter] Codex mobile approvals unavailable (${error.code || "listen failed"}); using native terminal.\n`);
    return null;
  }
  const bridgeId = randomUUID();
  const pending = new Map();
  const completedRequests = new Map();
  const fileChanges = new Map();
  const threadRequests = new Map();
  const ephemeralThreadRequests = new Set();
  const ephemeralThreadIds = new Set();
  let server, terminal;
  let closed = false, registered = false;

  function retireRequest(id, entry) {
    pending.delete(id);
    completedRequests.set(id, entry.forwardedToTerminal);
    if (completedRequests.size > 512) completedRequests.delete(completedRequests.keys().next().value);
  }

  function finish(id, reason) {
    const entry = pending.get(id);
    if (!entry) return;
    retireRequest(id, entry);
    if (entry.published) {
      const applied = entry.winner === "app" && reason === "server_resolved";
      void interactions.markResult(entry.card.request.interactionId, applied ? "applied" : "canceled", {
        reason: entry.winner === "terminal" ? "answered_on_terminal" : reason,
      });
    }
    entry.controller.abort();
  }
  const childRequests = new Map();
  const childRequestPrefix = "or-child-" + randomUUID() + "-";
  let mainThreadId = null;
  let lastSettings = {};
  const settingsWaiters = new Set();
  const registeredWaiters = new Set();
  function close() {
    if (closed) return;
    closed = true;
    for (const id of pending.keys()) finish(id, "codex_disconnected");
    for (const done of settingsWaiters) done(new Error("Codex disconnected"));
    registeredWaiters.clear();
    for (const settle of childRequests.values()) settle({ error: true });
    terminal?.terminate();
    endpoint.close();
    server?.stdin.end();
    server?.kill();
  }
  function observeSettings(threadId, values) {
    if (threadId !== mainThreadId || !threadId || !values) return;
    const mode = values.collaborationMode;
    const settings = mode?.settings;
    lastSettings = {
      model: settings?.model ?? values.model ?? lastSettings.model,
      effort: settings ? settings.reasoning_effort ?? null
        : Object.hasOwn(values, "effort") ? values.effort : values.reasoningEffort ?? lastSettings.effort,
      mode: mode?.mode ?? lastSettings.mode,
      developerInstructions: values.developerInstructions ?? lastSettings.developerInstructions,
      collaborationInstructions: settings
        ? settings.developer_instructions ?? null
        : lastSettings.collaborationInstructions,
      sandboxPolicy: values.sandboxPolicy
        ?? (values.sandbox === "read-only" ? { type: "readOnly" } : undefined)
        ?? lastSettings.sandboxPolicy,
    };
    onSettingsUpdated?.(lastSettings);
  }
  function send(frame) {
    if (!server.stdin.write(JSON.stringify(frame) + "\n") && terminal && !terminal.isPaused) {
      terminal.pause();
      server.stdin.once("drain", () => terminal?.resume());
    }
  }
  function observe(frame) {
    if (!frame.method) {
      onReply?.(frame);
      if (ephemeralThreadRequests.delete(frame.id)) {
        const ephemeralId = frame.result?.thread?.id;
        if (ephemeralId) ephemeralThreadIds.add(String(ephemeralId));
      }
      if (frame.result?.thread?.ephemeral && frame.result?.thread?.id) {
        ephemeralThreadIds.add(String(frame.result.thread.id));
      }
      const threadRequest = threadRequests.get(frame.id);
      if (threadRequest) {
        threadRequests.delete(frame.id);
        const thread = frame.result?.thread;
        if (thread && !thread.ephemeral && !thread.parentThreadId && !thread.source?.subAgent) {
          if (mainThreadId !== thread.id) {
            for (const done of settingsWaiters) done(new Error("Codex thread changed"));
            lastSettings = {};
          }
          mainThreadId = thread.id;
          observeSettings(mainThreadId, { ...threadRequest.settings, ...frame.result });
        }
        if (thread) onThread?.(thread, threadRequest);
      }
      return;
    }
    const { item, threadId, itemId } = frame.params || {};
    const statusThreadId = String(threadId || frame.params?.thread?.id || "");
    if (frame.method === "thread/status/changed" && (!statusThreadId || !ephemeralThreadIds.has(statusThreadId))) {
      onThreadStatus?.(statusThreadId || null, frame.params?.status);
    }
    if ((frame.method === "thread/closed" || frame.method === "thread/archived") && (!statusThreadId || !ephemeralThreadIds.has(statusThreadId))) {
      onThreadStatus?.(statusThreadId || null, { type: "idle" });
    }
    if (frame.method === "thread/closed" || frame.method === "thread/archived") {
      for (const [id, entry] of pending) {
        if (statusThreadId && entry.threadId === statusThreadId) finish(id, "thread_closed");
      }
      if (statusThreadId && statusThreadId === mainThreadId) {
        for (const done of settingsWaiters) done(new Error("Codex thread closed"));
        mainThreadId = null;
        lastSettings = {};
      }
    }
    if (frame.method === "thread/settings/updated" && threadId === mainThreadId) {
      observeSettings(threadId, frame.params?.threadSettings);
      for (const done of settingsWaiters) done(null, lastSettings);
    }
    if (frame.method === "turn/completed") {
      const completedTurnId = frame.params?.turn?.id;
      for (const [id, entry] of pending) {
        if (threadId && entry.threadId === threadId && (!entry.turnId || entry.turnId === completedTurnId)) {
          finish(id, "turn_completed");
        }
      }
    }
    if (frame.method === "turn/started" || frame.method === "turn/completed") {
      onTurn?.(threadId, frame.params?.turn?.id, frame.method);
    }
    if (frame.method === "thread/compacted" ||
        (item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(frame.method))) {
      onCompactItem?.(frame);
    }
    if (item?.type === "fileChange" && item.id) {
      const key = JSON.stringify([threadId, item.id]);
      const previousChanges = fileChanges.get(key);
      if (frame.method === "item/started") fileChanges.set(key, item.changes);
      if (frame.method === "item/completed") fileChanges.delete(key);
      const approvedChanges = item.changes ?? previousChanges;
      onFileChange?.(approvedChanges, { phase: frame.method === "item/started" ? "before" : "after", threadId });
    }
    if (frame.method === "serverRequest/resolved") {
      finish(frame.params.requestId, "server_resolved");
    }
  }
  function interceptRequest(frame, line) {
    if (!frame.method || frame.id == null) return false;
    if (pending.has(frame.id)) return true;
    completedRequests.delete(frame.id);
    const { threadId, itemId } = frame.params || {};
    let params = frame.params || {};
    if (frame.method === "item/fileChange/requestApproval" && !params.fileChanges) {
      params = { ...params, fileChanges: fileChanges.get(JSON.stringify([threadId, itemId])) };
    }
    const card = codexInteraction(frame.method, params, {
      sessionId, runtime: "codex-pty", interactionId: `codex:${bridgeId}:${frame.id}`,
      expiresAt: codexApprovalExpiresAt(),
    });
    if (!card) return false;
    const entry = {
      card, rawLine: line, winner: null, forwardedToTerminal: false,
      turnId: params.turnId || null, threadId: threadId || null, controller: new AbortController(),
    };
    pending.set(frame.id, entry);
    void resolveRequest(frame.id, entry);
    return true;
  }
  async function resolveRequest(id, entry) {
    const { signal } = entry.controller;
    const active = () => !closed && !signal.aborted && !entry.winner && pending.get(id) === entry;
    const manual = () => {
      if (!active()) return Promise.reject(new Error("interaction_aborted"));
      if (!entry.forwardedToTerminal) {
        entry.forwardedToTerminal = true;
        terminal.send(entry.rawLine);
      }
      if (registered) {
        entry.published = true;
        return interactions.request(entry.card.request, signal);
      }
      return new Promise((resolve, reject) => {
        const publish = () => resolve(manual());
        registeredWaiters.add(publish);
        signal.addEventListener("abort", () => {
          registeredWaiters.delete(publish);
          reject(new Error("interaction_aborted"));
        }, { once: true });
      });
    };
    try {
      const resolved = resolveInteraction
        ? await resolveInteraction(entry.card.request, { signal, onManualFallback: manual })
        : await manual();
      if (!active()) return;
      const result = entry.card.reply(resolved);
      entry.winner = resolved.autoResolved ? "autonomy" : "app";
      send({ id, result });
      if (resolved.autoResolved) {
        retireRequest(id, entry);
        entry.controller.abort();
        const report = () => Promise.resolve(onAutoResolved?.(entry.card.request, resolved)).catch(() => {});
        if (registered) await report();
        else registeredWaiters.add(report);
      }
    } catch {
      if (active() && !entry.forwardedToTerminal) {
        // An unavailable policy cannot stand in for a reader's decision.
        try {
          const resolved = await manual();
          if (!active()) return;
          const result = entry.card.reply(resolved);
          entry.winner = "app";
          send({ id, result });
        } catch { /* The terminal can still decide a forwarded request. */ }
      }
    }
  }
  endpoint.on("error", close);
  endpoint.on("connection", socket => {
    attached = true;
    terminal = socket;
    server = spawnServer("codex", ["app-server", ...extraServerConfigArgs, ...args.config], {
      env: { ...env, ...launch.env }, cwd: args.serverCwd, stdio: ["pipe", "pipe", "inherit"],
    });
    server.on("error", close);
    server.on("exit", close);
    server.stdin.on("error", close);
    socket.on("error", close);
    socket.on("close", close);
    const lines = createInterface({ input: server.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (!frame.method && typeof frame.id === "string" && frame.id.startsWith(childRequestPrefix)) {
        childRequests.get(frame.id)?.(frame);
        return;
      }
      if (interceptRequest(frame, line)) return;
      const resolvedId = frame.method === "serverRequest/resolved" ? frame.params?.requestId : null;
      if (resolvedId == null || (pending.get(resolvedId)?.forwardedToTerminal
          ?? completedRequests.get(resolvedId)) !== false) socket.send(line);
      observe(frame);
    });
    socket.on("message", bytes => {
      if (closed) return;
      let frame;
      try { frame = JSON.parse(bytes); } catch { close(); return; }
      if ((frame.method === "turn/start" || frame.method === "turn/steer") && onTurnRequest?.(frame) === false) {
        socket.send(JSON.stringify({id:frame.id,error:{code:-32602,message:"The App message belongs to another thread."}}));
        return;
      }
      if (frame.method === "thread/compact/start") onCompactRequest?.(frame);
      frame.params = clampCodexBridgePermission(frame.method, frame.params, args);
      if (["thread/start", "thread/resume"].includes(frame.method) && !frame.params?.ephemeral
          && !frame.params?.threadSource?.subAgent && !ephemeralThreadIds.has(frame.params?.threadId)
          && appendedDeveloperInstructions.trim()) {
        const existing = frame.params.developerInstructions;
        const padded = `\n\n${existing?.trim() || ""}\n\n`;
        if (!padded.includes(`\n\n${appendedDeveloperInstructions.trim()}\n\n`)) {
          frame.params.developerInstructions = [existing, appendedDeveloperInstructions].filter(Boolean).join("\n\n");
        }
      }
      if (frame.params?.ephemeral && threadMethods.has(frame.method)) {
        ephemeralThreadRequests.add(frame.id);
      } else if (threadMethods.has(frame.method)) {
        threadRequests.set(frame.id, {
          method: frame.method,
          source: typeof frame.params?.sessionStartSource === "string"
            ? frame.params.sessionStartSource
            : null,
          settings: frame.params,
        });
      }
      if (frame.method === "turn/start") observeSettings(frame.params?.threadId, frame.params);
      if (!frame.method && frame.id != null) {
        const entry = pending.get(frame.id);
        if (completedRequests.has(frame.id) || (entry && (entry.winner || !entry.forwardedToTerminal))) return;
        if (entry) entry.winner = "terminal";
      }
      send(frame);
    });
  });
  function request(method, params) {
    if (closed || !server?.stdin.writable) return Promise.reject(new Error("Codex disconnected"));
    const id = childRequestPrefix + randomUUID();
    return new Promise((resolve, reject) => {
      const settle = frame => {
        clearTimeout(timer);
        childRequests.delete(id);
        if (frame.error) reject(new Error(frame.error.message || "Codex did not confirm the request"));
        else resolve(frame.result);
      };
      const timer = setTimeout(() => settle({ error: true }), 5000);
      childRequests.set(id, settle);
      try { send({ id, method, params: clampCodexBridgePermission(method, params, args) }); }
      catch { settle({ error: true }); }
    });
  }
  return {
    close,
    request,
    get lastSettings() { return { ...lastSettings }; },
    async updateSettings(params) {
      if (!mainThreadId || params.threadId !== mainThreadId) throw new Error("native_session_not_ready");
      const wanted = params.collaborationMode;
      let done;
      let timeout;
      const confirmation = new Promise((resolve, reject) => {
        done = (error, settings) => {
          if (error) reject(error);
          else if (settings.model === wanted.settings.model && settings.mode === wanted.mode
              && (wanted.settings.reasoning_effort == null || settings.effort === wanted.settings.reasoning_effort)) {
            resolve(settings);
          }
        };
        settingsWaiters.add(done);
        timeout = setTimeout(() => done(new Error("codex_settings_update_not_confirmed")), 5000);
      });
      try {
        const [, settings] = await Promise.all([request("thread/settings/update", {
          ...params,
          ...(lastSettings.sandboxPolicy?.type === "readOnly" ? { sandboxPolicy: lastSettings.sandboxPolicy } : {}),
        }), confirmation]);
        return settings;
      } finally {
        clearTimeout(timeout);
        settingsWaiters.delete(done);
      }
    },
    hasPendingInput: () => pending.size > 0,
    hasPendingInputOutsideTurn: (turnId) => [...pending.values()].some(
      (entry) => entry.threadId !== mainThreadId || Boolean(entry.turnId && entry.turnId !== turnId),
    ),
    resolvePermission(payload) {
      const interactionId = payload.interactionId || payload.callId;
      const entry = [...pending.values()].find(item => item.card.request.interactionId === interactionId);
      if (!entry?.published || entry.winner || entry.card.request.kind !== "permission") return false;
      const action = { approved: "allow", approved_for_session: "allow", denied: "deny", abort: "cancel" }[payload.decision];
      if (!action) return false;
      return interactions.resolve({ ...payload, interactionId, action,
        response: { remember_for_session: payload.decision === "approved_for_session" },
      }).accepted;
    },
    onRegistered() {
      registered = true;
      const waiters = [...registeredWaiters];
      registeredWaiters.clear();
      for (const publish of waiters) publish();
    },
    launch: { ...launch, args: ["--remote", `ws://127.0.0.1:${endpoint.address().port}`,
      "--remote-auth-token-env", tokenEnv, ...args.tui], env: { ...launch.env, [tokenEnv]: token } },
  };
}
