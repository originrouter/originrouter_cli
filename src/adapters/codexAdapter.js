import { buildPtyPromptText } from "../attachments/attachmentDelivery.js";
import { watch } from "node:fs";
import { startCodexNativeBridge } from "./codex/nativeBridge.js";
import { TerminalAdapter } from "./terminalAdapter.js";
import {
  buildCodexModelProviderConfigArgs,
  CodexAppServerClient,
} from "./codex/appServerClient.js";
import { mapCodexAppServerEvent, mapCodexApprovalRequest, mapCodexNotification } from "./codex/eventMapper.js";
import { contextCompactionEvent } from "../agent/slashCommands.js";
import { CODEX_MAIN_ALIAS } from "../config/routes.js";
import { CodexJsonlScanner, readCodexConversationHistory } from "./codex/jsonlScanner.js";
import { CodexAuthoritativeThreadTracker } from "./codex/turnState.js";
import { assertNoCodexBypassFlag, assertSupportedCodexApprovalPolicy, buildCodexCollaborationMode } from "../runtime/codexAppServerPrimitives.js";
import { codexEffortLevelsForConfig } from "../runtime/codexModelCatalog.js";
import { createRewindTurnTracker, countTranscriptTurns } from "../rewind/turnTracker.js";
import { knownDefaultEffort } from "../runtime/modelEffortCatalog.js";
import { NativeModelControl } from "../runtime/nativeModelControl.js";
import {
  permissionEventToInteraction,
  INTERACTION_SOURCES,
} from "../runtime/agentInteractionContract.js";

// Stage 8.0: detect any of the four forms a user might pass to set the
// Codex model directly on the CLI: --model X, --model=X, -m X, -m=X.
// If present, we warn and pass args through unchanged (the user's value
// takes precedence). Otherwise we inject --model <CODEX_MAIN_ALIAS> so
// Codex Code's model lookup hits the local LiteLLM proxy alias, which
// routes.codex.main routes to the configured upstream.
export function extractCodexCliModelArg(args = []) {
  for (let index = 0; index < args.length; index += 1) {
    const a = String(args[index] ?? "");
    if (a === "--") break;
    if ((a === "--model" || a === "-m") && index + 1 < args.length) {
      const value = String(args[index + 1] ?? "").trim();
      return value || null;
    }
    if (a.startsWith("--model=")) {
      const value = a.slice("--model=".length).trim();
      return value || null;
    }
    if (a.startsWith("-m=")) {
      const value = a.slice("-m=".length).trim();
      return value || null;
    }
  }
  return null;
}

export function codexArgsDefineConfigKey(args = [], key = "") {
  const wanted = String(key || "").trim();
  if (!wanted) return false;
  const prefix = `${wanted}=`;
  for (let index = 0; index < args.length; index += 1) {
    const a = String(args[index] ?? "");
    if (a === "--") break;
    if ((a === "-c" || a === "--config") && index + 1 < args.length) {
      const expr = String(args[index + 1] ?? "").trim();
      if (expr === wanted || expr.startsWith(prefix)) return true;
      index += 1;
      continue;
    }
    if (a.startsWith("-c=")) {
      const expr = a.slice("-c=".length).trim();
      if (expr === wanted || expr.startsWith(prefix)) return true;
    } else if (a.startsWith("--config=")) {
      const expr = a.slice("--config=".length).trim();
      if (expr === wanted || expr.startsWith(prefix)) return true;
    }
  }
  return false;
}

function userProvidedModel(args) {
  return extractCodexCliModelArg(args) !== null
    || args.some((a) => a === "--model" || a === "-m" || a.startsWith("--model=") || a.startsWith("-m="));
}

export class CodexAdapter extends TerminalAdapter {
  constructor({ args = [], cwd = process.cwd(), appServerClient: appServerClientOverride = null, appServerAvailable: appServerAvailableOverride = null, nativeConfig = false } = {}) {
    super({ command: "codex", args });
    this.kind = "codex";
    this.pendingEvents = [];
    this.pendingApprovals = new Map();
    this.appServerClient = null;
    // Stage 8.9: test seams. If a caller passes an explicit
    // appServerAvailable flag, use it and skip the system probe. If
    // a caller passes a custom appServerClient, use it (the probe is
    // still performed only to set the boolean — it does not
    // actually open a process when an override is provided). The
    // default behaviour (no overrides) is unchanged.
    this.appServerAvailable = appServerAvailableOverride;
    this.appServerClientOverride = appServerClientOverride;
    this.cwd = cwd;
    this.startedAt = Date.now();
    this.scanner = new CodexJsonlScanner({ cwd, startedAt: this.startedAt });
    this.nativeConfig = Boolean(nativeConfig);
    this.routedModel = null;
    this.modelProvider = null;
    this.currentMode = "default";
    this.currentEffort = null;
    this.effortCatalogue = [];
    this.activeConcreteModel = null;
    this.nativeModelControl = null;
    this.settingsTail = Promise.resolve();
    this.threadStatusTracker = new CodexAuthoritativeThreadTracker();
    this.rewindTurns = createRewindTurnTracker();
  }

  currentRewindTurnId() {
    return this.rewindTurns.currentTurnId();
  }

  currentRewindTurnIndex() {
    return this.rewindTurns.currentTurnIndex();
  }

  currentRewindMessageId() {
    return this.rewindTurns.currentMessageId();
  }

  ensureRewindTurnBaseline() {
    if (this.rewindTurnBaselineLoaded) return;
    this.rewindTurnBaselineLoaded = true;
    const path = this.nativeThread?.path || this.scanner?.transcriptPath || "";
    const existing = countTranscriptTurns("codex", path);
    if (existing > 0) this.rewindTurns.reset({ initialIndex: existing });
  }

  setRoutedModel(model) {
    const value = String(model || "").trim();
    this.routedModel = value || null;
  }

  setModelProvider(modelProvider) {
    this.modelProvider = modelProvider?.baseUrl ? { ...modelProvider } : null;
  }

  setModelContext({ model, provider, config, effortCatalogue = [] }) {
    this.activeConcreteModel = model;
    this.activeModelProvider = provider;
    this.modelConfig = config;
    this.effortCatalogue = effortCatalogue;
    this.persistentEffortAtLaunch = this.routedEffortLevels().includes("persistent");
  }

  setInjections({ instructions = "", extraServerConfigArgs = [] }) {
    this.injections = { appendedDeveloperInstructions: instructions, extraServerConfigArgs };
  }

  routedEffortLevels() {
    return codexEffortLevelsForConfig(this.modelConfig, this.activeConcreteModel, this.activeModelProvider, this.effortCatalogue);
  }

  availableEfforts() {
    if (!this.nativeBridge) return [];
    if (this.nativeConfig) return this.nativeModelControl?.efforts() || [];
    return this.routedEffortLevels().filter((level) => level !== "persistent" || this.persistentEffortAtLaunch);
  }

  modeStatusEvent({ accepted, reason, requestId } = {}) {
    return {
      type: "agent.mode.status", provider: "codex", runtime: "codex-pty", sessionId: this.sessionId,
      mode: this.currentMode,
      modeControl: this.nativeBridge ? "supported" : "unsupported",
      availableModes: this.nativeBridge ? [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }] : [],
      accepted, reason, requestId,
    };
  }

  effortStatusEvent({ accepted, reason, requestId } = {}) {
    const availableEfforts = this.availableEfforts();
    return {
      type: "agent.effort.status", provider: "codex", runtime: "codex-pty", sessionId: this.sessionId,
      effort: this.currentEffort,
      effortControl: availableEfforts.length ? "supported" : "unsupported",
      availableEfforts, accepted, reason, requestId,
    };
  }

  publishControlStatus(...events) {
    let queued = false;
    for (const event of events) {
      if (this.sendControlStatus?.(event) === true) continue;
      this.pendingEvents.push(event);
      queued = true;
    }
    if (queued) this.onEventsReady?.();
  }

  changeSettings(update) {
    const threadId = this.nativeThread?.id;
    const result = this.settingsTail.then(async () => {
      if (!this.nativeBridge || !threadId || this.nativeThread?.id !== threadId) throw new Error("native_session_not_ready");
      const last = this.nativeBridge.lastSettings;
      const settings = {
        model: last.model || this.routedModel,
        mode: last.mode || this.currentMode,
        effort: last.effort ?? this.currentEffort,
        ...update,
      };
      if (settings.model === last.model && settings.mode === last.mode && settings.effort === last.effort) return;
      // Codex supplies its own instructions when entering a mode. Keep the
      // active mode's instructions on effort/model updates within that mode.
      const instructions = settings.mode === last.mode ? last.collaborationInstructions : null;
      await this.nativeBridge.updateSettings({
        threadId,
        collaborationMode: buildCodexCollaborationMode(
          settings.mode, settings.model, settings.effort, instructions,
        ),
      });
    });
    this.settingsTail = result.catch(() => {});
    return result;
  }

  async setMode(payload) {
    const { mode, requestId } = payload;
    let reason;
    if (!this.nativeBridge) reason = "mode_control_unsupported";
    else if (!["default", "plan"].includes(mode)) reason = "mode_unsupported";
    else {
      try { await this.changeSettings({ mode }); }
      catch (error) { reason = error.message; }
    }
    this.publishControlStatus(this.modeStatusEvent({ accepted: !reason, reason, requestId }));
    return !reason;
  }

  async setEffort(payload) {
    const { effort, requestId } = payload;
    const levels = this.availableEfforts();
    let reason;
    if (!levels.length) reason = "effort_control_unsupported";
    else if (!levels.includes(effort)) reason = "effort_level_unsupported";
    else {
      try { await this.changeSettings({ effort }); }
      catch (error) { reason = error.message; }
    }
    this.publishControlStatus(this.effortStatusEvent({ accepted: !reason, reason, requestId }));
    return !reason;
  }

  async reconcileEffortWithModel({ model, provider, config }) {
    if (!this.nativeBridge) return;
    this.activeConcreteModel = model;
    this.activeModelProvider = provider;
    this.modelConfig = config;
    const levels = this.availableEfforts();
    if (this.currentEffort && !levels.includes(this.currentEffort)) {
      const fallback = knownDefaultEffort(model);
      await this.changeSettings({ effort: levels.includes(fallback) ? fallback : null });
    }
    this.publishControlStatus(this.effortStatusEvent());
  }

  modelStatusEvent(values) {
    return this.nativeModelControl?.status({ sessionId: this.sessionId, ...values }) || {
      type: "agent.model.status", provider: "codex", runtime: "codex-pty", sessionId: this.sessionId,
      source: "native", model: null, modelControl: "unsupported", availableModels: [], ...values,
    };
  }

  async setModel(payload) {
    const result = await this.nativeModelControl?.set(payload)
      || { accepted: false, reason: "model_control_unsupported" };
    this.publishControlStatus(this.modelStatusEvent({ ...result, requestId: payload.requestId }));
    return result.accepted;
  }

  describe() {
    return {
      ...super.describe(),
      adapter: this.kind,
      // Stage 8.4: gate structuredSources on the app-server path so the
      // relay doesn't claim "codex-app-server" is one of the sources
      // when we fell back to terminal-only.
      structuredSources: this.nativeBridge || this.appServerAvailable
        ? ["codex-app-server", "codex-jsonl", "terminal-output"]
        : ["codex-jsonl", "terminal-output"],
      // Stage 8.4: top-level runtime tag. `"codex-app-server"` when
      // the structured app-server path is active, `null` otherwise.
      // The relay/UI uses this to label the session; the session log
      // also writes the same value (src/local/localAgentSession.js).
      runtime: this.appServerAvailable ? "codex-app-server" : "codex-pty",
    };
  }

  buildLaunch() {
    // The native TUI path starts Codex itself, so the same launch-line rule the
    // app-server runtime applies has to hold here: a session launched with one
    // of these flags has no approval path back to OriginRouter, and there is no
    // later point at which that can be restored.
    if (this.nativeBridge) return this.nativeBridge.launch;
    assertNoCodexBypassFlag(this.args);
    assertSupportedCodexApprovalPolicy(this.args);
    let args = this.args.slice();
    if (this.nativeConfig) {
      return {
        command: "codex",
        args,
        env: {},
      };
    }
    const effectiveModelProvider = this.modelProvider
      && codexArgsDefineConfigKey(args, "model_context_window")
      ? { ...this.modelProvider, contextWindow: null }
      : this.modelProvider;
    const providerArgs = buildCodexModelProviderConfigArgs(effectiveModelProvider);
    const launchModel = this.routedModel || CODEX_MAIN_ALIAS;
    if (!userProvidedModel(args)) {
      // routes.codex.main is the source of truth. Proxy routes resolve to the
      // fixed OriginRouter alias; direct OriginRouter and remote routes
      // resolve to their actual configured model id.
      args = [...providerArgs, "--model", launchModel, ...args];
    } else {
      process.stderr.write(
        "warning: --model passed on the command line; it bypasses routes.codex.main.\n" +
        "Use `originrouter route set codex.main --provider <name> --model <model>` instead.\n",
      );
      args = [...providerArgs, ...args];
    }
    return {
      command: "codex",
      args,
      // Defensive fallback for clients that ignore --model.
      env: { OPENAI_MODEL: launchModel },
    };
  }

  handleOutput(data) {
    const events = [];
    if (this.nativeBridge) return events;
    if (data.includes("approval") || data.includes("permission")) {
      events.push({ type: "agent.possible_permission", provider: "codex", text: data });
    }
    return events;
  }

  async beforeStart({
    sessionId, cwd, env, interactions, resolveCodexInteraction, onCodexAutoResolved,
    sendControlStatus, onEventsReady, attachmentContext,
  }) {
    // Stage 8.9: capture sessionId for dual-emit. The Codex event
    // mapper never sees sessionId; the adapter enriches here.
    this.sessionId = sessionId ?? null;
    this.cwd = cwd || this.cwd;
    this.startedAt = Date.now();
    this.attachmentContext = attachmentContext;
    this.onEventsReady = onEventsReady;
    this.sendControlStatus = sendControlStatus;
    this.scanner = new CodexJsonlScanner({ cwd: this.cwd, startedAt: this.startedAt });
    this.scanner.attachmentContext = this.attachmentContext;
    if (interactions && this.appServerAvailable === null) {
      this.nativeBridge = await startCodexNativeBridge({
        launch: this.buildLaunch(), sessionId, cwd: this.cwd, env, interactions,
        ...this.injections,
        resolveInteraction: resolveCodexInteraction,
        onAutoResolved: onCodexAutoResolved,
        onSettingsUpdated: ({ model, mode, effort }) => {
          const events = [];
          const modelChanged = Boolean(model && model !== this.currentNativeModel);
          if (mode && mode !== this.currentMode) {
            this.currentMode = mode;
            events.push(this.modeStatusEvent());
          }
          if (modelChanged) {
            this.currentNativeModel = model;
            if (this.nativeModelControl?.models.length) events.push(this.modelStatusEvent());
          }
          if (effort !== undefined && effort !== this.currentEffort) {
            this.currentEffort = effort;
            events.push(this.effortStatusEvent());
          } else if (modelChanged && this.nativeModelControl?.models.length) {
            events.push(this.effortStatusEvent());
          }
          if (events.length) this.publishControlStatus(...events);
        },
        onTurnRequest: frame => this.observeSubmissionRequest(frame),
        onReply: frame => {
          this.observeSubmissionReply(frame);
          const compact = this.nativeCompact;
          if (!compact || compact.rpcId !== frame.id || !frame.error) return;
          this.nativeCompact = null;
          if (!compact.requestId) return;
          this.pendingEvents.push(contextCompactionEvent("codex", "failed", {
            commandName: "compact", commandRequestId: compact.requestId,
            detail: String(frame.error.message || "").slice(0, 512),
          }));
          onEventsReady?.();
        },
        onCompactRequest: frame => {
          if (frame.params?.threadId !== this.nativeThread?.id) return;
          const pending = this.appCompactInput;
          this.appCompactInput = null;
          this.nativeCompact = {
            rpcId: frame.id,
            requestId: pending && Date.now() - pending.at < 5_000 ? pending.id : null,
          };
        },
        onCompactItem: frame => {
          if (frame.params?.threadId !== this.nativeThread?.id) return;
          for (let event of mapCodexNotification(frame.method, frame.params)) {
            const compact = this.nativeCompact;
            if (compact && (!compact.operationId || compact.operationId === event.operationId ||
                (event.compactionFallback && event.nativeTurnId && event.nativeTurnId === compact.nativeTurnId))) {
              compact.operationId = event.operationId;
              compact.nativeTurnId = event.nativeTurnId;
              event = { ...event, commandName: "compact", commandRequestId: compact.requestId };
              if (event.phase === "completed") this.nativeCompact = null;
            }
            this.pendingEvents.push(event);
          }
          onEventsReady?.();
        },
        // The TUI can notify before its rollout is flushed. Keep a file
        // notification armed until the ordered reader observes that boundary.
        // Late tool rows then stay on the correct side of the turn end.
        onTurn: (threadId, turnId, method) => {
          if (this.nativeThread?.id !== threadId || !turnId) return;
          this.ensureRewindTurnBaseline();
          if (method === "turn/started") {
            if (this.rewindTurns.activeTurn()) this.rewindTurns.updateTurnId(turnId);
            else this.rewindTurns.beginTurn({ turnId });
          } else if (method === "turn/completed") {
            this.rewindTurns.endTurn();
          }
          this.rolloutBoundary = { turnId, start: method === "turn/started" };
          if (!this.rolloutWatcher && this.nativeThread.path && onEventsReady) {
            try {
              this.rolloutWatcher = watch(this.nativeThread.path, { persistent: false }, onEventsReady);
              this.rolloutWatcher.on("error", () => this.closeRolloutWatcher());
            } catch { /* Periodic reconciliation covers unavailable files. */ }
          }
          onEventsReady?.();
        },
        onFileChange: (changes, { phase } = {}) => {
          if (!changes) return;
          try { this.rewindObserver?.onCodexFileChange?.(changes, { phase: phase || "before" }); } catch {}
        },
        onThreadStatus: (notifiedThreadId, status) => {
          const observed = this.threadStatusTracker.observeStatus(notifiedThreadId, status);
          if (observed.changed) {
            this.pendingEvents.push({
              type: "agent.turn.state",
              provider: "codex",
              state: observed.state,
              source: "codex_thread_status",
            });
            onEventsReady?.();
          }
        },
        onThread: (thread, meta = null) => {
          if (thread.ephemeral || thread.parentThreadId || thread.source?.subAgent || !thread.id) return;
          const hadThread = Boolean(this.nativeThread);
          if (this.nativeThread?.id !== thread.id) {
            if (this.nativeThread) this.submission?.finish("native_delivery_uncertain");
            this.nativeCompact = null;
            this.appCompactInput = null;
            this.closeRolloutWatcher();
            this.previousThread = this.nativeThread;
            this.scanner = new CodexJsonlScanner({ cwd: this.cwd, startedAt: this.startedAt });
            this.scanner.attachmentContext = this.attachmentContext;
            this.rewindTurns.reset({ initialIndex: countTranscriptTurns("codex", thread.path || "") });
            this.rewindTurnBaselineLoaded = true;
            const initialStatus = this.threadStatusTracker.reset(thread.id, thread.status);
            if (initialStatus.changed) {
              this.pendingEvents.push({
                type: "agent.turn.state",
                provider: "codex",
                state: initialStatus.state,
                source: "codex_thread_status",
              });
            }
          } else {
            this.threadStatusTracker.setMainThreadId(thread.id);
          }
          this.nativeThread = thread;
          if (this.nativeModelControl && !this.nativeModelsReady) {
            this.nativeModelsReady = this.nativeModelControl.refresh().then(() => {
              this.publishControlStatus(this.modelStatusEvent(), this.effortStatusEvent());
            });
          }
          this.scanner.transcriptPath = thread.path || null;
          const source = meta?.source === "clear"
            ? "clear"
            : meta?.method === "thread/fork"
              ? "branch"
              : meta?.method === "thread/resume"
                ? "resume"
                : meta?.method === "thread/start" && hadThread
                  ? "new"
                  : null;
          this.pendingEvents.push({
            type: "agent.session.start", provider: "codex", sessionId: thread.id,
            cwd: thread.cwd, transcriptPath: thread.path,
            ...(source ? { source } : {}),
          });
          onEventsReady?.();
        },
      });
      if (this.nativeBridge) {
        if (this.nativeConfig) this.nativeModelControl = new NativeModelControl({
          enabled: true, provider: "codex", runtime: "codex-pty", current: () => this.currentNativeModel,
          load: async () => (await this.nativeBridge.request("model/list", { limit: 100 })).data.map((item) => ({
            id: item.model || item.id, displayName: item.displayName,
            efforts: (item.supportedReasoningEfforts || []).map((level) => typeof level === "string" ? level : level.reasoningEffort || level.effort),
          })),
          apply: async (model) => {
            const levels = this.nativeModelControl.models.find((item) => item.id === model)?.efforts || [];
            await this.changeSettings({ model, effort: levels.includes(this.currentEffort) ? this.currentEffort : null });
          },
        });
        return true;
      }
    }
    if (this.appServerAvailable === null) {
      this.appServerAvailable = false;
    }
    if (!this.appServerAvailable) {
      this.pendingEvents.push({
        type: "agent.adapter.status",
        provider: "codex",
        appServerAvailable: false,
        state: "native_tui_limited",
        message: "This launch uses native Codex terminal input and JSONL mirroring. Answer approvals in the terminal.",
      });
      return false;
    }

    this.appServerClient = this.appServerClientOverride || new CodexAppServerClient();
    this.appServerClient.onEvent((event) => {
      // Stage 8.4: when the app-server process exits, deny any UI
      // permission cards that were waiting on its response. The
      // app-server client only owns the JSON-RPC response-timer side;
      // the outer promise returned to the UI lives here in
      // pendingApprovals. We resolve them BEFORE running the mapper
      // so the relay sees the per-card denial first, then the
      // adapter.status event that summarises the session end.
      if (event.type === "patch_apply_begin" && event.changes) {
        try { this.rewindObserver?.onCodexFileChange?.(event.changes, { phase: "before" }); } catch {}
      } else if (event.type === "patch_apply_end" && event.changes) {
        try { this.rewindObserver?.onCodexFileChange?.(event.changes, { phase: "after" }); } catch {}
      }
      if (event.type === "codex.app_server.exit" || event.type === "codex.app_server.force_kill") {
        for (const [callId, pending] of this.pendingApprovals) {
          pending.resolve("denied");
          this.pendingEvents.push({
            type: "agent.permission.resolved",
            provider: "codex",
            callId,
            decision: "denied",
            reason: "app_server_exit",
          });
        }
        this.pendingApprovals.clear();
      }
      this.pendingEvents.push(...mapCodexAppServerEvent(event));
    });
    this.appServerClient.onApproval((request) => {
      const legacy = mapCodexApprovalRequest(request);
      // Stage 8.9: dual-emit. Legacy first (the relay expects it),
      // then the new agent.interaction.requested envelope for the
      // App card model. pendingApprovals is keyed by callId, which
      // equals interactionId.
      this.pendingEvents.push(legacy);
      if (this.sessionId != null) {
        try {
          const interaction = permissionEventToInteraction(legacy, {
            source: INTERACTION_SOURCES.APP_SERVER,
            runtime: this.appServerAvailable ? "codex-app-server" : null,
            sessionId: this.sessionId,
            createdAt: Date.now(),
          });
          this.pendingEvents.push(interaction);
        } catch (err) {
          console.error(`[codexAdapter] dual-emit failed: ${err.message}`);
        }
      }
      return new Promise((resolve) => {
        this.pendingApprovals.set(legacy.callId, {
          resolve,
          createdAt: Date.now(),
          request,
        });
      });
    });
    await this.appServerClient.connect({ cwd, env });
    this.pendingEvents.push({
      type: "agent.adapter.status",
      provider: "codex",
      appServerAvailable: true,
    });
  }

  onRegistered() {
    this.nativeBridge?.onRegistered();
  }

  // Keep the TUI in control of its composer, queue and native shortcuts.
  // Bracketed paste gives multiline and burst input an explicit end before
  // Enter. A successful PTY write alone cannot confirm native submission.
  async submitRemoteMessage(executor, message, { isCommand, onRefusal, requestId, messageId, stagedAttachments = [] } = {}) {
    if (this.submission) return false;
    if (!isCommand && !this.rewindTurns.activeTurn()) {
      this.ensureRewindTurnBaseline();
      this.rewindTurns.beginTurn({ turnId: null, messageId: messageId || requestId || null });
    }
    if (stagedAttachments.length) message = buildPtyPromptText(message, stagedAttachments);
    const write = async options => {
      if (executor.submitMessage) return (await executor.submitMessage(message, options)) !== false;
      executor.write(message);
      await new Promise(resolve => setTimeout(resolve, 30));
      executor.write("\r");
      return true;
    };
    if (isCommand) {
      if (this.nativeBridge && message.trim() === "/compact") {
        const pending = { id: requestId, at: Date.now() };
        this.appCompactInput = pending;
        const accepted = await write();
        if (!accepted && this.appCompactInput === pending) this.appCompactInput = null;
        return accepted;
      }
      return write();
    }
    let finish;
    const receipt = new Promise(resolve => { finish = resolve; });
    this.submission = { message, finish, ownerId: this.nativeThread?.id, startedAt: Date.now() };
    const timer = setTimeout(() => finish("native_delivery_uncertain"), 8000);
    try {
      if (!(await write({ bracketedPaste: true }))) return false;
      const reason = await receipt;
      if (reason) onRefusal?.(reason);
      return !reason;
    } finally {
      clearTimeout(timer);
      this.submission = null;
    }
  }

  observeSubmissionRequest({ id, method, params }) {
    const pending = this.submission;
    if (!pending && id != null && method === "turn/start" && this.nativeThread?.id === params?.threadId &&
        Array.isArray(params?.input) && params.input.length) {
      const requests = this.railTerminalTurns ??= new Set();
      requests.add(id);
      if (requests.size > 16) requests.delete(requests.values().next().value);
    }
    if (!pending || id == null || pending.requestId != null || !pending.ownerId || !Array.isArray(params?.input)) return;
    const text = params.input.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (pending.message.trim() !== text.trim()) return;
    if (params.threadId !== pending.ownerId || this.nativeThread?.id !== pending.ownerId) {
      // The TUI may be reading a child when an App paste reaches Enter.
      // Refuse this correlated submission before the bridge writes it upstream.
      pending.finish("native_not_ready");
      return false;
    }
    pending.requestId = id;
  }

  observeSubmissionReply(frame) {
    if (this.railTerminalTurns?.delete(frame.id) && !frame.error) {
      this.pendingEvents.push({ type: "agent.task.started", provider: "codex", userTurnStarted: true });
      this.onEventsReady?.();
    }
    if (this.submission?.requestId != null && frame.id === this.submission.requestId) {
      this.submission.finish(frame.error ? "native_not_ready" : null);
    }
  }

  scanStructuredEvents() {
    if (this.nativeBridge && !this.nativeThread?.path) return this.pendingEvents.splice(0);
    const scanned = this.nativeBridge
      ? this.scanner.scan().filter(event => event.type !== "agent.session.start")
      : this.scanner.scan();
    for (const event of scanned) {
      if (event.type === "agent.session.start") event.transcriptPath ||= this.scanner.transcriptPath;
      const boundary = this.rolloutBoundary;
      if (boundary && event.id === boundary.turnId && (boundary.start
        ? event.type === "agent.task.started"
        : ["agent.task.aborted", "agent.task.complete", "agent.task.failed"].includes(event.type))) {
        this.closeRolloutWatcher();
      }
      if (!this.nativeBridge && event.type === "user.text" &&
          this.submission && Date.parse(event.createdAt) >= this.submission.startedAt &&
          event.text.trim() === this.submission.message.trim()) this.submission.finish(null);
    }
    const compact = this.nativeCompact;
    const backgroundActive = this.threadStatusTracker.hasActiveChildren();
    return [...this.pendingEvents.splice(0), ...scanned.map(event => {
      let next = compact?.operationId && compact.operationId === event.operationId
        ? { ...event, commandName: "compact", commandRequestId: compact.requestId }
        : event;
      if (["agent.task.complete", "agent.task.aborted", "agent.task.failed"].includes(next.type)
          && (backgroundActive || this.nativeBridge?.hasPendingInputOutsideTurn?.(next.id))) {
        next = { ...next, fullyIdle: false, backgroundActive: true };
      }
      return next;
    })];
  }

  closeRolloutWatcher() {
    this.rolloutWatcher?.close();
    this.rolloutWatcher = null;
    this.rolloutBoundary = null;
  }

  transcriptForThread(id) {
    return [this.nativeThread, this.previousThread].find(thread => thread?.id === id)?.path || null;
  }

  getTranscriptPath() {
    return this.scanner.transcriptPath || null;
  }

  readConversationHistory(options = {}) {
    return readCodexConversationHistory(this.getTranscriptPath(), { ...options, attachmentContext: this.attachmentContext?.() });
  }

  hasBlockingInput() {
    return this.nativeBridge?.hasPendingInput() || false;
  }

  resolvePermission(payload) {
    if (this.nativeBridge) return this.nativeBridge.resolvePermission(payload);
    const { callId, interactionId, decision, reason, decisionSource } = payload;
    // Stage 8.9: accept interactionId as an alias for callId so the
    // new agent.interaction.resolve envelope (which carries
    // interactionId) flows through the same pendingApprovals map.
    // The map is keyed by the same string either way.
    const key = callId || interactionId;
    const pending = this.pendingApprovals.get(key);
    if (!pending) {
      this.pendingEvents.push({
        type: "agent.permission.resolve.error",
        provider: "codex",
        callId: key,
        message: "No pending Codex approval found for this id.",
      });
      return;
    }

    this.pendingApprovals.delete(key);
    pending.resolve(decision || "denied");
    this.pendingEvents.push({
      type: "agent.permission.resolved",
      provider: "codex",
      callId: key,
      decision: decision || "denied",
      reason: reason || undefined,
      decisionSource: decisionSource || undefined,
    });
    return true;
  }

  cleanup() {
    this.closeRolloutWatcher();
    this.submission?.finish("native_delivery_uncertain");
    this.nativeBridge?.close();
    for (const [callId, pending] of this.pendingApprovals) {
      pending.resolve("denied");
      this.pendingEvents.push({
        type: "agent.permission.resolved",
        provider: "codex",
        callId,
        decision: "denied",
        reason: "adapter cleanup",
      });
    }
    this.pendingApprovals.clear();
    this.appServerClient?.disconnect();
  }
}
