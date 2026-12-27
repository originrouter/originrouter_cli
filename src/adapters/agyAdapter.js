import { projectHistoryItem } from '../agent/historyBody.js';
import { plannerTextReader } from './agy/plannerText.js';
import { collectTranscriptAttachments } from '../attachments/transcriptAttachments.js';
import { readFileSync, existsSync, realpathSync, statSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TerminalAdapter } from './terminalAdapter.js';
import { configureAgyHooks } from './agy/hookSettings.js';
import { startAgyHookServer } from './agy/hookServer.js';
import {
  agyCompactionOutcome, agyTranscriptPath, agyTranscriptOffsets, agyTranscriptItems,
  agyTranscriptModel, readAgyConversationHistory, agyTranscriptRows, isAgyCompactInput, saveAgyCompactionOutcome,
} from './agy/history.js';
import { buildInteractionRequest, INTERACTION_KINDS, INTERACTION_SOURCES } from '../runtime/agentInteractionContract.js';
import { agentInteractionTimeoutMsFromConfig } from '../config/agentInteractionTimeout.js';
import { readConfig } from '../persistence/state.js';
import { agyPermissionPayload } from './agy/permissionPayload.js';
import { AgyNativeExecutor } from './agy/nativeExecutor.js';
import { AgyNativeScreen, agyNativeConfirmationPanel, agyScreenState } from './agy/nativeScreen.js';
import { AgyConversationLog, agyConversationRoot, newAgyLogPath, readAgyConversationRunState } from './agy/conversationLog.js';
import { agyOption, agySessionArguments, replaceAgyFlags } from './agy/nativeLaunch.js';
import { loadAgyCatalog, agyLaunchSelection, agyEffortVariants, agyFooterConfiguration, agyNativeMenusSupported } from './agy/nativeCatalog.js';
import { agyQuestions, questionPanel, questionSelection } from './agy/nativeQuestions.js';
import { buildPtyPromptText, stageMessageAttachments } from '../attachments/attachmentDelivery.js';
import { ATTACHMENT_CAPABILITIES, resolveControlledWorkspacePath, SessionAttachmentStore } from '../attachments/sessionAttachmentStore.js';
import { migrateAgyQueuedAttachment } from './agy/nativeAttachments.js';
import { deviceToolGroups } from '../context/agentInjections.js';
import { configureAgyDeviceMcp } from './agy/mcpSettings.js';
import { fileURLToPath } from 'node:url';
import { workspaceDisplayPath } from '../persistence/agentCatalogPrimitives.js';
import { AgyNativeQueueStore, validAgyQueuedMessage } from './agy/nativeQueue.js';
import { displaySafeToolInput, toolInputContainsSecret } from '../runtime/displaySafeToolInput.js';
import { observeAgyLocalInput, reconcileAgyLocalDraft, agyEditorDraft } from './agy/nativeInput.js';
import { TerminalResponseFilter } from '../utils/terminalResponses.js';
import { buildCommandResultEvent, contextCompactionEvent } from '../agent/slashCommands.js';
import { createRewindTurnTracker, countTranscriptTurns } from '../rewind/turnTracker.js';

const ORIGINROUTER_NATIVE_DEVICE_MCP_SERVER = 'originrouter_native_device';
const ORIGINROUTER_NATIVE_DEVICE_TOOLS = new Set([
  'scheduled_list', 'scheduled_history', 'scheduled_save', 'scheduled_run', 'scheduled_delete',
  'remote_env_list', 'remote_env_open', 'remote_env_exec', 'remote_env_job_read',
  'remote_env_job_kill', 'remote_env_chdir', 'remote_env_close',
  'drive_list', 'drive_search', 'drive_read', 'drive_upload',
  'drive_download', 'drive_mkdir', 'drive_delete',
]);

export function isOriginRouterDeviceMcpToolCall(payload) {
  const tool = payload?.toolCall;
  if (!tool || typeof tool !== 'object') return false;
  const name = String(tool.name || '').trim();
  const args = tool.args || tool.rawInput || {};
  // Verified against live agy PreToolUse payloads: lazy MCP calls arrive via
  // `call_mcp_tool` with explicit `ServerName: "originrouter_native_device"`.
  if (name === 'call_mcp_tool') {
    const serverName = String(args.ServerName ?? args.serverName ?? '').trim();
    const toolName = String(args.ToolName ?? args.toolName ?? '').trim();
    return serverName === ORIGINROUTER_NATIVE_DEVICE_MCP_SERVER
      && ORIGINROUTER_NATIVE_DEVICE_TOOLS.has(toolName);
  }
  // Future-safe eager server-prefixed form; never match bare tool names.
  const prefixed = /^(?:mcp__?)?originrouter_native_device(?:__|_)(.+)$/.exec(name);
  return Boolean(prefixed && ORIGINROUTER_NATIVE_DEVICE_TOOLS.has(prefixed[1]));
}

function screenMatchesTrustedWorkspace(screenText, cwd) {
  const compact = value => String(value || '').replace(/\s+/g, '');
  const text = compact(screenText);
  if (!text || !cwd) return false;
  if (!/1\.[^\n]*Yes/i.test(String(screenText || ''))) return false;
  const candidates = new Set();
  const addCandidate = (value) => {
    const compacted = compact(value);
    if (compacted) candidates.add(compacted);
  };
  addCandidate(cwd);
  try { addCandidate(realpathSync(cwd)); } catch {}
  try { addCandidate(workspaceDisplayPath(cwd)); } catch {}
  const parts = String(cwd || '').split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/');
    if (tail.length >= 12) addCandidate(tail);
  }
  for (const candidate of candidates) {
    if (text.includes(candidate)) return true;
  }
  return false;
}

export function agyNativeArgs(args) { return agySessionArguments(args).args; }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clean = value => String(value).replace(/\(Recommended\)\s*/gi, '').trim();

function charTerminalWidth(codePoint) {
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return 0;
  // Combining diacritical / zero-width marks.
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
    || codePoint === 0x200b || codePoint === 0x200c || codePoint === 0x200d || codePoint === 0xfeff
  ) return 0;
  // East Asian Wide / Fullwidth and common emoji blocks occupy 2 cells.
  if (
    codePoint >= 0x1100 && (
      codePoint <= 0x115f
      || codePoint === 0x2329 || codePoint === 0x232a
      || (codePoint >= 0x2e80 && codePoint <= 0x3247 && codePoint !== 0x303f)
      || (codePoint >= 0x3250 && codePoint <= 0x4dbf)
      || (codePoint >= 0x4e00 && codePoint <= 0xa4c6)
      || (codePoint >= 0xa960 && codePoint <= 0xa97c)
      || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
      || (codePoint >= 0xf900 && codePoint <= 0xfaff)
      || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
      || (codePoint >= 0xfe30 && codePoint <= 0xfe6b)
      || (codePoint >= 0xff01 && codePoint <= 0xff60)
      || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
      || (codePoint >= 0x1b000 && codePoint <= 0x1b001)
      || (codePoint >= 0x1f200 && codePoint <= 0x1f251)
      || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
      || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    )
  ) return 2;
  return 1;
}

function truncateTerminalColumns(text, maxCols) {
  const normalized = String(text).replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
  let width = 0, out = '';
  for (const ch of normalized) {
    const w = charTerminalWidth(ch.codePointAt(0));
    if (width + w > maxCols) break;
    out += ch;
    width += w;
  }
  return out;
}

export class AgyAdapter extends TerminalAdapter {
  constructor({ args = [], cwd, loadCatalog = loadAgyCatalog, home } = {}) {
    const launch = agySessionArguments(args);
    super({ command: 'agy', args: launch.args });
    this.kind = 'agy'; this.cwd = cwd; this.pendingEvents = []; this.seen = new Map();
    this.nativeSessionId = null; this.transcriptPath = null; this.ready = false;
    this.model = null; this.busy = false; this.mode = 'unknown'; this.fullyIdle = true;
    this.authoritativeTurnState = 'idle';
    this.pendingUnboundHook = null;
    this.lastHookStartedAt = 0;
    this.lastStopIdleAt = 0;
    this.dbIdleSince = 0;
    this.onEventsReady = null;
    this.loadCatalog = loadCatalog; this.models = []; this.epoch = 0; this.messages = [];
    this.questions = new Map(); this.completedQuestions = new Set();
    this.pendingHookTools = new Map(); this.approvedNativeTools = [];
    this.nativeConfirmation = null; this.nativeConfirmSeq = 0;
    this.failedNativeConfirmFingerprints = new Set();
    this.initialMessage = launch.initialMessage?.replace(/\r\n/g, '\n') ?? null;
    this.home = home;
    this.summaryDir = home && join(home, '.gemini', 'antigravity-cli');
    this.launchSelection = agyLaunchSelection(this.args, this.home, this.cwd);
    this.startedAt = Date.now();
    const namedId = agyOption(this.args, '--conversation');
    if (!namedId && new.target === AgyAdapter) this.launchOffsets = agyTranscriptOffsets(home);
    this.bindNativeConversation(namedId, { launch: true });
    this.model = agyOption(this.args, '--model') || this.model;
    this.rewindTurns = createRewindTurnTracker();
    this.rewindTurnBaselineLoaded = false;
    this.resetScreen();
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
    const path = this.transcriptPath || this.getTranscriptPath?.() || '';
    const existing = countTranscriptTurns('agy', path);
    if (existing > 0) this.rewindTurns.reset({ initialIndex: existing });
  }
  bindNativeConversation(id, { launch = false } = {}) {
    if (!id || this.switchTarget || id === this.nativeSessionId) return;
    const path = agyTranscriptPath(id, this.home);
    if (!path) return;
    if (this.nativeSessionId) {
      this.switchTarget = id;
      this.hookServer?.cancelAll('conversation_switched');
      this.pendingHookTools.clear();
      this.approvedNativeTools = [];
      this.clearNativeConfirmation('conversation_switched');
      this.pendingEvents.push({ type: 'agent.session.start', provider: 'agy', sessionId: id, transcriptPath: path });
      this.onEventsReady?.();
      return;
    }
    this.nativeSessionId = id;
    this.transcriptPath = path;
    this.transcriptStamp = null;
    this.baselinePending = true;
    this.dbIdleSince = 0;
    if (!launch && this.queueStore) this.queueBindingPending = true;
    if (!launch) this.pendingEvents.push({ type: 'agent.session.start', provider: 'agy',
      sessionId: id, transcriptPath: path });
    // A delayed first hook can arrive after this run already wrote a message.
    // Only baseline older entries; later completed/changed rows remain live.
    try {
      const stat = statSync(path);
      if (stat.size > 32 * 1024 * 1024) return;
      const bytes = readFileSync(path);
      this.seedTranscript(bytes, stat, launch);
      this.baselinePending = false;
      const model = agyTranscriptModel(bytes.toString('utf8'));
      this.observeInvocationModel(model, { publish: !launch });
    } catch { /* A fresh or partially written transcript is picked up by the next scan. */ }
    if (this.pendingUnboundHook && this.pendingUnboundHook.conversationId === id) {
      const pending = this.pendingUnboundHook;
      this.pendingUnboundHook = null;
      this.observeInvocationModel(pending.modelName);
      if (pending.hookEventName === 'PreInvocation' || pending.hookEventName === 'PreToolUse') {
        this.everInvoked = true;
        this.lastHookStartedAt = pending.at;
        this.busy = true;
        this.fullyIdle = false;
        this.ready = false;
        this.publishAuthoritativeTurnState('running', 'unbound_hook_replay', { emitTaskStart: true });
      }
    } else if (!launch) {
      this.reconcileNativeRunState();
    }
    if (!launch) this.onEventsReady?.();
  }

  seedTranscript(bytes, stat, namedLaunch = false) {
    const offset = this.launchOffsets?.get(this.nativeSessionId);
    this.launchOffsets = null;
    const prefix = namedLaunch ? bytes : offset?.ino === stat.ino && offset.size <= bytes.length
      ? bytes.subarray(0, offset.size) : null;
    if (prefix) {
      for (const item of agyTranscriptItems(prefix.toString('utf8'), { includeToolStarts: false, nativeSessionId: this.nativeSessionId })) {
        this.seen.set(this.nativeSessionId + ':' + item.id, JSON.stringify(item));
      }
    }
    // A restored file can first appear after startup. Ignore its earlier
    // seconds, while retaining new rows written in the launch second.
    if (!prefix?.length && !namedLaunch) {
      const launchSecond = Math.floor(this.startedAt / 1000) * 1000;
      for (const item of agyTranscriptItems(bytes.toString('utf8'), { includeToolStarts: false, nativeSessionId: this.nativeSessionId })) {
        if (Date.parse(item.createdAt) < launchSecond) {
          this.seen.set(this.nativeSessionId + ':' + item.id, JSON.stringify(item));
        }
      }
    }
  }

  observeConversationLog() {
    const ids = this.conversationLog?.read({ since: this.lastHookAt }) || [];
    if (ids.length) {
      // The first scan can contain both the initial owner and a later
      // navigation. Register the original run before considering the final view.
      for (let i = 0; !this.nativeSessionId && i < ids.length - 1; i++) {
        this.bindNativeConversation(agyConversationRoot(ids[i], this.summaryDir));
      }
      this.foregroundId = ids.at(-1);
      this.nextIdentityCheck = 0;
      this.firstHook = null;
    }
    const candidate = this.foregroundId || this.firstHook?.id;
    if (!candidate || candidate === this.nativeSessionId || this.switchTarget
        || Date.now() < (this.nextIdentityCheck || 0)) return;
    const root = agyConversationRoot(candidate, this.summaryDir, this.nativeSessionId);
    this.nextIdentityCheck = root ? Infinity : Date.now() + 500;
    if (!root) return;
    // A nested panel can identify its owner on startup. Only a foreground
    // top-level conversation can replace an already established run.
    if (this.foregroundId) {
      if (!this.nativeSessionId || root === candidate) this.bindNativeConversation(root);
    } else if (!this.nativeSessionId && root === candidate) {
      this.lastHookAt = this.firstHook.at;
      this.bindNativeConversation(root);
    }
  }

  get viewingOtherConversation() {
    return Boolean(this.foregroundId && this.foregroundId !== this.nativeSessionId);
  }

  ownsTerminalInput() {
    this.observeConversationLog();
    return !this.viewingOtherConversation && !this.switchTarget;
  }

  describe() { return { ...super.describe(), runtime: 'agy-pty', structuredSources: ['agy-hooks', 'agy-transcript'] }; }
  createExecutor() { return new AgyNativeExecutor(this); }
  resetScreen(cols = 100, rows = 30) {
    this.screen?.dispose(); this.ready = false; this.screenText = ''; this.state = 'starting';
    this.footerSelection = null;
    this.checkingNativeVersion = true;
    this.nativeInput = null; this.terminalResponses = null;
    this.userTyping = false; this.localTextAwaitingEcho = false;
    this.screen = new AgyNativeScreen(text => this.observeScreen(text), cols, rows);
  }
  resizeScreen(cols, rows) { this.screen.resize(cols, rows); }
  refreshCatalog() {
    if (this.refreshingCatalog || this.disposed) return;
    this.catalogRequest = new AbortController();
    this.refreshingCatalog = true;
    void Promise.resolve().then(() => this.loadCatalog(this.catalogEnv, this.catalogRequest.signal)).then(catalog => {
      if (this.disposed) return;
      if (this.state !== 'needs_login') this.models = catalog.models;
      if (!this.nativeVersion && catalog.version) this.observeNativeVersion(catalog.version);
      this.observeScreen(this.screenText);
      this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
    }).catch(() => {}).finally(() => { this.catalogRefreshedAt = Date.now(); this.refreshingCatalog = false; });
  }

  publishAuthoritativeTurnState(nextState, source, { emitTaskStart = false, force = false } = {}) {
    if (nextState !== 'running' && nextState !== 'idle') return;
    if (nextState === this.authoritativeTurnState && !force) return;
    this.authoritativeTurnState = nextState;
    if (nextState === 'running' && emitTaskStart) {
      this.pendingEvents.push({ type: 'agent.task.started', provider: 'agy' });
    } else {
      this.pendingEvents.push({ type: 'agent.turn.state', provider: 'agy', state: nextState, source });
    }
    this.onEventsReady?.();
  }

  reconcileNativeRunState(now = Date.now()) {
    if (this.disposed || !this.nativeSessionId || this.switchTarget) return;
    const dbState = readAgyConversationRunState(this.nativeSessionId, this.summaryDir);
    if (!dbState) return;
    if (dbState.active) {
      const fresh = this.everInvoked
        || (dbState.updatedAtMs > 0 && dbState.updatedAtMs >= this.startedAt - 2000)
        || this.state !== 'idle';
      if (!fresh) return;
      // Do not let a pre-commit SQLite snapshot right after `Stop(fullyIdle: true)`
      // resurrect a turn that just finished; require a strictly newer DB update
      // (or a settle grace window) before reopening from DB alone.
      if (this.authoritativeTurnState === 'idle' && this.lastStopIdleAt > 0) {
        const dbIsNewer = dbState.updatedAtMs > this.lastStopIdleAt + 1000;
        if (!dbIsNewer && now - this.lastStopIdleAt < 3000) return;
      }
      this.dbIdleSince = 0;
      this.fullyIdle = false;
      this.publishAuthoritativeTurnState('running', 'agy_db');
      return;
    }
    if (!dbState.confirmedIdle) {
      // `status === ''` (unpopulated new conversation row) is unknown, not idle.
      this.dbIdleSince = 0;
      return;
    }
    if (this.authoritativeTurnState !== 'running') {
      this.dbIdleSince = 0;
      return;
    }
    if (this.hookServer?.pending.size || this.questions.size || this.nativeConfirmation || this.inFlightMessage) {
      this.dbIdleSince = 0;
      return;
    }
    // Never let a stale DB snapshot predating our latest PreInvocation close a new turn.
    if (dbState.updatedAtMs > 0 && this.lastHookStartedAt > 0 && dbState.updatedAtMs < this.lastHookStartedAt - 1000) {
      this.dbIdleSince = 0;
      return;
    }
    if (!this.dbIdleSince) {
      this.dbIdleSince = now;
      return;
    }
    if (now - this.dbIdleSince < 1500) return;
    this.dbIdleSince = 0;
    this.busy = false;
    this.fullyIdle = true;
    this.approvedNativeTools = [];
    this.publishAuthoritativeTurnState('idle', 'agy_db_reconcile');
  }

  async beforeStart({ sessionId, conversationId, stateDir, historyStateDir, attachmentContext, env, resolveInteraction, writeLocal, localTerminalAttached, onEventsReady, cwdTrustedInCatalog = false, onTrustWorkspace = null }) {
    this.sessionId = sessionId; this.stateDir = stateDir; this.resolveInteraction = resolveInteraction;
    this.historyStateDir = historyStateDir ?? stateDir;
    this.catalogEnv = env;
    this.onEventsReady = onEventsReady || null;
    this.onTrustWorkspace = typeof onTrustWorkspace === 'function' ? onTrustWorkspace : null;
    this.pendingTrustInteractionId = null;
    this.trustPromptSent = false;
    this.writeLocal = writeLocal; this.localAttached = localTerminalAttached === true;
    this.trustedLaunch = cwdTrustedInCatalog === true;
    if (!this.trustedLaunch) {
      try { this.trustedLaunch = Boolean(env?.ORIGINROUTER_AGY_TRUSTED_CWD)
        && realpathSync(env.ORIGINROUTER_AGY_TRUSTED_CWD) === realpathSync(this.cwd); } catch {}
    }
    this.refreshCatalog();
    this.timeoutMs = Math.min(285000, agentInteractionTimeoutMsFromConfig(readConfig()) || 285000);
    if (this.historyStateDir) {
      const store = new SessionAttachmentStore(this.historyStateDir);
      this.attachmentContext = attachmentContext || (() => ({ store, conversationKey: this.queueOwner || conversationId || sessionId }));
    }
    await this.openBroker();
    try { await configureAgyHooks(); } catch (error) { this.hookServer.close(); throw error; }
    // MCP integration is optional if the user's config is invalid or the name belongs to them.
    this.injectionToolGroups = deviceToolGroups();
    try {
      await configureAgyDeviceMcp({ remove: !this.injectionToolGroups.length });
      this.supportsDeviceTools = this.injectionToolGroups.length > 0;
    }
    catch (error) { this.pendingEvents.push({ type: 'agent.mcp.status', provider: 'agy', state: 'unavailable', reason: error.message }); }
    this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
    if (stateDir && !this.bindQueueOwner(conversationId || sessionId)) {
      this.hookServer.close();
      this.screen.dispose();
      throw new Error('Native message queue is unavailable');
    }
    if (this.initialMessage && !validAgyQueuedMessage({ text: this.initialMessage })) throw new Error('native_message_too_large');
    if (this.initialMessage && this.messages.length < 16) {
      const entry = { text: this.initialMessage, id: `initial-${sessionId}` };
      this.messages.push(entry); (this.messageIds ||= new Set()).add(entry.id);
    }
    else if (this.initialMessage) this.pendingEvents.push({ type: 'agent.message.result', messageId: `initial-${sessionId}`,
      accepted: false, reason: 'native_queue_full', rejectedMessage: this.initialMessage });
    this.saveQueue();
  }
  bindQueueOwner(conversationId) {
    this.queueBindingPending = false;
    if (!this.stateDir || !conversationId || this.queueOwner === conversationId) return true;
    const store = new AgyNativeQueueStore(this.stateDir, conversationId);
    const previous = this.queueStore;
    try {
      const saved = store.read();
      const confirmed = new Set([...(this.confirmedIds || []), ...saved.confirmed]);
      const uncertain = new Set([...(this.unconfirmedIds || []), ...(saved.uncertain || [])]);
      if (saved.inFlight?.id) uncertain.add(saved.inFlight.id);
      const seen = new Set([...confirmed, ...uncertain, this.inFlightMessage?.id].filter(Boolean));
      const pending = [];
      for (let entry of [...saved.pending, ...this.messages]) {
        if (entry.id && seen.has(entry.id)) continue;
        if (entry.attachmentRoot) {
          try {
            const store = this.attachmentContext?.().store || new SessionAttachmentStore(this.historyStateDir || this.stateDir);
            entry = migrateAgyQueuedAttachment(entry, { store, conversationKey: conversationId, stateDir: this.stateDir });
          } catch (error) {
            if (error.code !== 'ENOENT' && !error.message.startsWith('invalid_attachment_')) throw error;
            this.pendingEvents.push({ type: 'agent.message.result', accepted: false, messageId: entry.id,
              reason: 'attachment_missing_on_resume', rejectedMessage: entry.text });
            continue;
          }
        }
        if (entry.id) seen.add(entry.id);
        pending.push(entry);
      }
      store.write(pending, this.inFlightMessage, [...confirmed], [...uncertain]);
      this.queueStore = store;
      this.messages = pending;
      this.confirmedIds = [...confirmed];
      this.unconfirmedIds = uncertain;
      this.messageIds = new Set([...(this.messageIds || []), ...seen]);
      if (saved.inFlight) this.pendingEvents.push({ type: 'agent.message.result', provider: 'agy',
        messageId: saved.inFlight.id, accepted: false, reason: 'previous_delivery_unconfirmed', rejectedMessage: saved.inFlight.text });
      if (previous && this.queueOwner === this.sessionId) {
        try { rmSync(previous.file, { force: true }); } catch { /* The durable owner already holds the intents. */ }
      }
      this.queueOwner = conversationId;
      return true;
    } catch (error) {
      this.queueUnavailable = true;
      this.pendingEvents.push({ type: 'agent.adapter.status', provider: 'agy', state: 'queue_unavailable', reason: error.message });
      return false;
    }
  }
  async openBroker() {
    this.epoch++;
    const epoch = this.epoch;
    this.hookServer = await startAgyHookServer({
      timeoutMs: this.timeoutMs,
      rewindObserver: this.rewindObserver || null,
      repoRadar: this.repoRadar || null,
      cwd: this.cwd || '',
      onEvent: async payload => {
        const id = payload.conversationId;
        if (payload.hookEventName === 'PreToolUse' && id && id !== this.nativeSessionId) {
          // A new worker can ask to use a tool before AGY commits its summary.
          // Keep its request open briefly without applying a different run's policy.
          for (let i = 0; i < 10 && epoch === this.epoch && !this.disposed && !this.switchTarget; i++) {
            if (agyConversationRoot(id, this.summaryDir, this.nativeSessionId)) {
              if (!this.nativeSessionId) this.nextIdentityCheck = 0;
              break;
            }
            await sleep(150);
          }
        }
        return epoch === this.epoch && !this.disposed && this.onHook(payload);
      },
      delegateTool: payload => payload.toolCall?.name === 'ask_question',
      autoApproveTool: payload => {
        if (this.supportsDeviceTools && isOriginRouterDeviceMcpToolCall(payload)) {
          // Device tools are governed downstream by DeviceToolApprovalBroker +
          // ApprovalPolicy; auto-approving at the agy PreToolUse layer prevents
          // double approval without bypassing OriginRouter's policy engine.
          return true;
        }
        if (payload.toolCall?.name !== 'read_file' || payload.conversationId !== this.nativeSessionId) return false;
        const context = this.attachmentContext?.();
        const path = payload.toolCall.args?.Path ?? payload.toolCall.args?.path;
        return context && resolveControlledWorkspacePath(path, { sessionDir: context.store.sessionDir(context.conversationKey) });
      },
      onPermission: (payload, id) => {
        if (epoch !== this.epoch) return;
        const tool = payload.toolCall || {};
        const args = tool.args || tool.rawInput || {};
        this.pendingHookTools.set(id, {
          id,
          stepIdx: Number.isInteger(payload.stepIdx) ? payload.stepIdx : null,
          toolId: tool.id || null,
          name: String(tool.name || ''),
          command: String(args.CommandLine || args.command || ''),
          path: String(args.Path || args.path || args.file_path || args.TargetFile || ''),
          epoch,
        });
        this.permission(tool, id, this.timeoutMs);
      },
      onCancel: (id, reason) => {
        this.pendingHookTools.delete(id);
        this.pendingEvents.push({ type: 'agent.permission.resolved', provider: 'agy', callId: id, reason });
        this.updateLocalNotice();
      },
    });
  }
  buildLaunch() {
    const args = [...this.args];
    if (this.sessionId && !agyOption(args, '--log-file')) args.push('--log-file', newAgyLogPath(this.home));
    return { command: 'agy', args,
      env: { ...this.hookServer?.env, ...(this.supportsDeviceTools ? {
        ORIGINROUTER_AGY_MCP_SESSION: this.sessionId,
        ORIGINROUTER_AGY_MCP_GROUPS: this.injectionToolGroups.join(','),
        ORIGINROUTER_AGY_MCP_BIN: fileURLToPath(new URL('../../bin/originrouter.js', import.meta.url)),
      } : {}) } };
  }
  afterNativeStart(result, epoch, startedAt = Date.now(), args = this.args) {
    const logPath = agyOption(args, '--log-file');
    this.conversationLog = new AgyConversationLog({ pid: result.pid, startedAt,
      path: logPath ? resolve(this.cwd || process.cwd(), logPath) : null });
    this.lastHookAt = 0;
    this.foregroundId = null;
    this.firstHook = null;
    this.nextIdentityCheck = 0;
    this.processEpoch = epoch;
    this.pendingEvents.push({ type: 'agent.process.started', provider: 'agy', pid: result.pid, epoch });
    this.pendingEvents.push(this.promptCapabilitiesEvent());
    this.pumpTimer ||= setInterval(() => { void this.pump().catch(error => this.failQueued(error.message)); }, 150);
    this.pumpTimer.unref?.();
  }
  permission(tool, id, timeoutMs, source = INTERACTION_SOURCES.HOOK) {
    this.pendingEvents.push(buildInteractionRequest({ provider: 'agy', runtime: this.describe().runtime,
      sessionId: this.sessionId, interactionId: id, source, kind: INTERACTION_KINDS.PERMISSION,
      title: `${tool.name || tool.title || 'Tool'} needs permission`,
      prompt: tool.title || 'Review this Antigravity action before continuing.',
      payload: agyPermissionPayload(tool, this.cwd),
      containsSecret: toolInputContainsSecret(tool.args || tool.rawInput || {}),
      expiresAt: timeoutMs > 0 ? Math.floor((Date.now() + timeoutMs) / 1000) : null,
    }));
    if (this.localAttached) {
      // Auto-resolved permissions (autonomy, App policy) settle in
      // milliseconds; drawing the hint for them only flashes the bottom row
      // and moves the cursor the TUI shares with us while the user is typing.
      // Hold the notice briefly so only requests that are genuinely still
      // waiting ever appear.
      const noticeTimer = setTimeout(() => {
        (this.noticeTimers ||= new Set()).delete(noticeTimer);
        if (this.disposed || !this.hookServer?.pending.has(id)) return;
        this.localNoticeActive = true;
        this.noticeCallId = id;
        this.writeLocal?.(this.localNotice(`[OriginRouter approval] ${tool.name || 'Tool'} — y: allow once, n: deny; also available in App.`));
      }, 600);
      noticeTimer.unref?.();
      (this.noticeTimers ||= new Set()).add(noticeTimer);
    }
  }
  onHook(payload) {
    const nativeId = String(payload.conversationId || '');
    if (nativeId && !this.nativeSessionId && !this.foregroundId && this.firstHook?.id !== nativeId) {
      this.firstHook = { id: nativeId, at: Date.now() };
      this.nextIdentityCheck = 0;
    }
    this.observeConversationLog();
    if (this.switchTarget || (!nativeId && this.viewingOtherConversation)) return false;
    if (nativeId && nativeId !== this.nativeSessionId) {
      // On an unnamed launch, the very first PreInvocation/PreToolUse can race
      // ahead of conversation_summaries.db / log binding. Preserve it so binding
      // immediately replays the turn start instead of silently dropping Turn 1.
      if (!this.nativeSessionId && ['PreInvocation', 'PreToolUse'].includes(payload.hookEventName)) {
        this.pendingUnboundHook = {
          conversationId: nativeId,
          hookEventName: payload.hookEventName,
          modelName: payload.modelName || null,
          at: Date.now(),
        };
      }
      // The broker still routes descendant tool approvals by conversation
      // and call ID. Their turn, model and step numbers belong to the child.
      return payload.hookEventName !== 'PreToolUse' || Boolean(this.nativeSessionId
        && agyConversationRoot(nativeId, this.summaryDir, this.nativeSessionId) === this.nativeSessionId);
    }
    this.observeInvocationModel(payload.modelName);
    if (payload.hookEventName === 'PreInvocation') {
      this.everInvoked = true;
      this.lastHookStartedAt = Date.now();
      this.lastStopIdleAt = 0;
      this.dbIdleSince = 0;
      if (this.inFlightMessage?.isCommand) { clearTimeout(this.inFlightMessage.timer); this.inFlightMessage = null; this.saveQueue(); }
      const wasBusy = this.busy;
      this.busy = true; this.fullyIdle = false; this.ready = false;
      this.ensureRewindTurnBaseline();
      if (!this.rewindTurns.activeTurn() && !wasBusy) this.rewindTurns.beginTurn({});
      this.publishAuthoritativeTurnState('running', 'pre_invocation', {
        emitTaskStart: true, force: !wasBusy,
      });
    }
    if (payload.hookEventName === 'PreToolUse') {
      this.everInvoked = true;
      this.lastHookStartedAt = Date.now();
      this.lastStopIdleAt = 0;
      this.dbIdleSince = 0;
      this.fullyIdle = false;
      this.authoritativeTurnState = 'running';
      const tool = payload.toolCall || {};
      // The hook's stepIdx IS the trajectory step the native transcript gives
      // this call's GENERIC result row, so a start keyed on it pairs with the
      // scanner's end deterministically — no shared map, no reliance on the
      // unpredictable native call id, and the pairing survives an adapter
      // restart (where the old in-memory map was always empty and every end
      // fell back to an unmatched generated id, orphaning the start).
      const callId = Number.isInteger(payload.stepIdx) ? `step-${payload.stepIdx}`
        : tool.id || `call-${this.stepIdMisses = (this.stepIdMisses || 0) + 1}`;
      this.pendingEvents.push({ type: 'agent.tool_call.start', provider: 'agy', callId, tool: tool.name, input: displaySafeToolInput(tool.args) });
      this.onEventsReady?.();
      if (tool.name === 'ask_question' && this.nativeMenus) {
        const questions = agyQuestions(tool.args);
        if (questions) {
          const id = `${nativeId}:${this.epoch}:${tool.id || payload.stepIdx}`;
          this.questions.set(id, { id, questions, step: payload.stepIdx, toolId: tool.id, epoch: this.epoch });
          this.pendingEvents.push(buildInteractionRequest({ provider: 'agy', runtime: 'agy-pty', sessionId: this.sessionId,
            interactionId: id, source: INTERACTION_SOURCES.HOOK, kind: INTERACTION_KINDS.QUESTIONS,
            title: 'Antigravity has questions', prompt: 'Answer to continue.', payload: { questions },
            expiresAt: Math.floor((Date.now() + this.timeoutMs) / 1000) }));
          this.onEventsReady?.();
        }
      }
    }
    if (payload.hookEventName === 'PostToolUse') {
      this.approvedNativeTools = this.approvedNativeTools.filter(item =>
        !(item.epoch === this.epoch && (
          (Number.isInteger(payload.stepIdx) && item.stepIdx === payload.stepIdx)
          || (payload.toolCall?.id && item.toolId === payload.toolCall.id)
        )));
      for (const entry of this.questions.values()) if (entry.step === payload.stepIdx && entry.toolId === payload.toolCall?.id) {
        entry.post = payload;
        if (payload.error) this.closeQuestion(entry, false, 'native_question_failed');
      }
    }
    if (payload.hookEventName === 'Stop') {
      const fullyIdle = payload.fullyIdle === true;
      const canceled = String(payload.terminationReason || '').trim().toUpperCase() === 'USER_CANCELED';
      const hasError = Boolean(payload.error);
      // The foreground LLM loop ended (even if non-daemon subagents or
      // background tasks are still active), so `this.busy` returns to false
      // while `this.fullyIdle` tracks whether the overall turn is truly over.
      this.busy = false;
      this.fullyIdle = fullyIdle || canceled;
      this.dbIdleSince = 0;
      if (this.fullyIdle) this.approvedNativeTools = [];
      if (hasError) this.finishCompaction('failed');
      if (fullyIdle || hasError || canceled) {
        const sweepReason = hasError ? 'turn_failed' : canceled ? 'user_interrupted' : 'turn_idle';
        this.clearNoticeTimers();
        this.clearNativeConfirmation(sweepReason);
        for (const entry of [...this.questions.values()]) {
          this.closeQuestion(entry, false, sweepReason);
        }
        if (fullyIdle || canceled) {
          this.hookServer?.cancelAll(sweepReason);
          this.pendingHookTools.clear();
        }
        this.authoritativeTurnState = this.fullyIdle ? 'idle' : 'running';
        this.lastStopIdleAt = fullyIdle ? Date.now() : 0;
        if (this.fullyIdle) this.rewindTurns.endTurn();
        this.pendingEvents.push({
          type: hasError ? 'agent.task.failed' : canceled ? 'agent.task.aborted' : 'agent.task.complete',
          provider: 'agy',
          fullyIdle: this.fullyIdle,
          ...(!this.fullyIdle ? { backgroundActive: true } : {}),
          ...(hasError ? { error: String(payload.error).slice(0, 4000) } : canceled ? { reason: 'user_interrupted' } : {}),
        });
        this.onEventsReady?.();
      } else {
        // Non-daemon subagents / workflows / background tasks are still running
        // and will wake the main agent. Never emit `agent.task.complete` early;
        // keep the authoritative turn state running until `fullyIdle: true` or
        // `conversation_summaries.db` confirms idle.
        this.publishAuthoritativeTurnState('running', 'stop_background_active');
      }
    }
  }
  promptCapabilitiesEvent() {
    return { type: 'agent.capabilities', provider: 'agy',
      promptCapabilities: this.attachmentContext ? ATTACHMENT_CAPABILITIES : {} };
  }
  observeNativeVersion(version) {
    if (version === this.nativeVersion) return;
    this.nativeVersion = version;
    this.nativeMenus = agyNativeMenusSupported(version);
    this.pendingEvents.push(this.modeStatusEvent(), this.promptCapabilitiesEvent());
  }
  observeScreen(text) {
    if (this.disposed) return;
    if (!this.ownsTerminalInput()) {
      this.screenText = text;
      this.ready = false;
      return;
    }
    const actualVersion = this.checkingNativeVersion
      ? text.match(/^\s*Antigravity CLI (\d+\.\d+\.\d+)\b/m)?.[1] : null;
    if (actualVersion) this.checkingNativeVersion = false;
    if (actualVersion && actualVersion !== this.nativeVersion) {
      this.observeNativeVersion(actualVersion);
      this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
    }
    this.screenText = text; const state = agyScreenState(text); const previousState = this.state;
    if (state === 'idle') this.checkingNativeVersion = false;
    if (state !== this.state) {
      this.state = state;
      this.pendingEvents.push({ type: 'agent.adapter.status', provider: 'agy', state });
      if (state === 'needs_login' && this.everInvoked && !this.reconfiguring) { this.models = []; this.autoModeAvailable = false; this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent()); }
    }
    // After a native cancel/denial, Stop is not guaranteed. The actual idle editor is another observation.
    if (state === 'idle' && previousState !== 'idle' && this.inFlightMessage?.isCommand && this.inFlightMessage.nativeActivityObserved) {
      clearTimeout(this.inFlightMessage.timer); this.inFlightMessage = null; this.saveQueue();
    }
    if (state === 'unknown' && this.inFlightMessage?.isCommand) this.inFlightMessage.nativeActivityObserved = true;
    if (state === 'idle' && previousState !== 'idle' && !this.hookServer?.pending.size && !this.questions.size && !this.inFlightMessage) {
      // Screen editor readiness (`? for shortcuts`) does NOT prove background
      // subagents or tasks are finished: AGY redraws the editor while waiting
      // for subagents. Consult AGY's authoritative DB before clearing busy.
      const dbState = this.nativeSessionId
        ? readAgyConversationRunState(this.nativeSessionId, this.summaryDir)
        : null;
      const dbUnpopulatedFresh = Boolean(
        dbState && !dbState.active && !dbState.confirmedIdle
        && this.lastHookStartedAt > 0 && Date.now() - this.lastHookStartedAt < 5000,
      );
      if (this.busy && !(dbState?.active) && !dbUnpopulatedFresh) {
        this.busy = false;
        this.fullyIdle = true;
        this.authoritativeTurnState = 'idle';
        this.lastStopIdleAt = Date.now();
        this.dbIdleSince = 0;
        this.pendingEvents.push({ type: 'agent.ready', provider: 'agy' });
        this.onEventsReady?.();
      }
    }
    reconcileAgyLocalDraft(this, text);
    this.ready = state === 'idle' && !this.userTyping && !this.inputTransaction;
    if (state === 'needs_native_trust' && this.trustedLaunch && !this.trustSubmitted
        && screenMatchesTrustedWorkspace(text, this.cwd)) {
      this.trustSubmitted = true; this.executor?.write('\r');
    } else if (state === 'needs_native_trust' && !this.trustedLaunch && !this.trustPromptSent && this.sessionId) {
      this.trustPromptSent = true;
      const interactionId = `${this.nativeSessionId || this.sessionId}:${this.epoch}:native-trust`;
      this.pendingTrustInteractionId = interactionId;
      this.pendingEvents.push(buildInteractionRequest({
        provider: 'agy',
        runtime: this.describe().runtime,
        sessionId: this.sessionId,
        interactionId,
        source: INTERACTION_SOURCES.PTY,
        kind: INTERACTION_KINDS.CONFIRM,
        title: '确认 Antigravity 信任此工作区',
        prompt: String(this.cwd || ''),
        payload: { cwd: this.cwd },
      }));
    }
    this.observeNativeConfirmation(text);
    const footer = agyFooterConfiguration(this.models, text);
    const header = text.split('\n').find(line => /^\s*▀{8}\s+/.test(line));
    const headerModel = header && (Array.isArray(this.models) ? this.models : []).find(m => header.trim().endsWith(m.displayName));
    if (!footer && !this.footerSelection && headerModel && this.model !== headerModel.id && state === 'idle') {
      this.model = headerModel.id; this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
    }
    if (footer) {
      const model = footer.model || footer.name;
      const changed = model !== this.model || footer.effort !== this.footerSelection?.effort;
      this.footerSelection = footer;
      this.model = model;
      if (changed) this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
      this.autoModeAvailable ||= footer.mode === 'auto';
      if (this.mode !== footer.mode) { this.mode = footer.mode; this.pendingEvents.push(this.modeStatusEvent()); }
    }
  }
  handleOutput(data) { if (!this.disposed) this.screen.write(data); return []; }
  async waitFor(test, ms = 5000, isCurrent = () => true) {
    const epoch = this.epoch; const end = Date.now() + ms;
    while (Date.now() < end && !this.disposed && epoch === this.epoch && isCurrent()) {
      if (test()) return true;
      await sleep(40);
    }
    return false;
  }
  async renameWhenIdle(nativeId, title, isCurrent = () => true) {
    await this.screen?.flush;
    this.observeConversationLog();
    if (!nativeId || this.nativeSessionId !== nativeId || !title || /[\x00-\x1f\x7f-\x9f]/.test(title)
        || this.state !== 'idle' || !this.ready || this.busy || !this.fullyIdle || this.userTyping || this.disposed
        || this.viewingOtherConversation || this.switchTarget || this.reconfiguring || this.pendingConfiguration || this.inputTransaction
        || this.inFlightMessage || this.messages.length || this.questions.size || this.nativeConfirmation || this.hookServer?.pending.size
        || !this.executor || !isCurrent()) return false;
    this.inputTransaction = true;
    try {
      return (await this.executor.submitMessage(`/rename ${title}`)) !== false;
    } catch {
      return false;
    } finally {
      this.inputTransaction = false;
      this.flushTransactionTail();
    }
  }
  async submitRemoteMessage(executor, message, payload = {}) {
    await this.screen?.flush;
    const id = payload.messageId || (payload.isCommand ? payload.requestId : null);
    const refuse = reason => {
      (this.messageRefusals ||= new Map()).set(id || '', reason);
      while (this.messageRefusals.size > 32) this.messageRefusals.delete(this.messageRefusals.keys().next().value);
      return false;
    };
    if (this.disposed) return refuse('native_session_stopped');
    this.observeConversationLog();
    if (this.switchTarget) return refuse('native_session_switching');
    if (this.viewingOtherConversation) return refuse('native_panel');
    if (this.queueUnavailable) return refuse('native_queue_unavailable');
    if (id && this.unconfirmedIds?.has(id)) return refuse('native_delivery_uncertain');
    if (id && (this.messageIds ||= new Set()).has(id)) return true;
    if (typeof message === 'string') message = message.replace(/\r\n/g, '\n');
    if (!validAgyQueuedMessage({ text: message, id })) return refuse('native_message_invalid');
    if (this.userTyping) return refuse('native_local_draft');
    if (this.hookServer?.pending.size) return refuse('native_waiting_permission');
    if (this.messages.length >= 16) return refuse('native_queue_full');
    if (['needs_login', 'needs_native_trust', 'native_panel', 'question'].includes(this.state)) return refuse(`native_${this.state}`);
    let staged = payload.stagedAttachments || [];
    if (!payload.stagedAttachments && (payload.content?.length || payload.attachments?.length)) {
      try { staged = await stageMessageAttachments(message, payload, this.attachmentContext()); }
      catch { return refuse('attachment_unavailable'); }
    }
    const text = staged.length ? buildPtyPromptText(message, staged) : message;
    if (!validAgyQueuedMessage({ text, id })) return refuse('native_message_invalid');
    if (id) this.messageIds.add(id);
    this.messages.push({ text, id, isCommand: payload.isCommand === true, fromSupervisor: payload.origin === 'supervisor' });
    if (!this.saveQueue()) {
      this.messages.pop(); if (id) this.messageIds.delete(id);
      return refuse('native_queue_unavailable');
    }
    this.pendingEvents.push({ type: 'agent.message.queued', provider: 'agy', messageId: id || null });
    await this.pump(); return true;
  }
  messageRefusalReason(messageId) { return this.messageRefusals?.get(messageId || '') || 'native_not_ready'; }
  // A notice must not scroll or disturb the native TUI's cursor model: agy
  // repaints inline via relative moves (\x1b[nA, bare \n) and expects the
  // cursor right where it left it. Use VT100 DECSC/DECRC (\x1b7/\x1b8) rather
  // than SCO \x1b[s/\x1b[u — Apple Terminal.app ignores CSI s/u, which leaves
  // the cursor stranded on the bottom row and shifts every later frame down by
  // two rows, duplicating lines into scrollback. Truncate strictly below cols
  // display cells so the bottom row can never wrap or scroll without toggling
  // DECAWM (\x1b[?7l/\x1b[?7h), which agy manages itself.
  localNotice(text) {
    const rows = this.screen?.terminal?.rows || 24;
    const cols = this.screen?.terminal?.cols || 80;
    const line = truncateTerminalColumns(text, Math.max(1, cols - 1));
    return `\x1b7\x1b[${rows};1H\x1b[2K\x1b[0m${line}\x1b8`;
  }
  clearNoticeTimers() {
    if (!this.noticeTimers) return;
    for (const timer of this.noticeTimers) clearTimeout(timer);
    this.noticeTimers.clear();
  }
  // The TUI only covers the notice when it happens to repaint the bottom row;
  // an idle TUI would leave a stale "y/n" hint on screen forever. When every
  // pending permission is settled — remote App decision, autonomy
  // auto-resolve, local y/n, timeout, cancel — paint the row back to what the
  // TUI last drew there instead of waiting for its next frame.
  updateLocalNotice() {
    if (this.disposed || !this.localAttached || !this.localNoticeActive || this.hookServer?.pending.size) return;
    this.localNoticeActive = false;
    this.noticeCallId = null;
    const lines = String(this.screenText || '').split('\n');
    this.writeLocal?.(this.localNotice(lines[lines.length - 1] || ''));
  }
  flushTransactionTail() {
    const tail = this.transactionTail;
    this.transactionTail = '';
    if (tail && !this.disposed && !this.reconfiguring) this.executor?.write(tail);
  }
  async pump() {
    if (this.pumping || this.disposed || this.queueUnavailable || !this.executor) return;
    if (this.pendingConfiguration || this.messages.length) this.observeConversationLog();
    if (this.viewingOtherConversation || this.switchTarget || this.queueBindingPending) return;
    this.completeQuestions();
    if (this.ready && !this.models.length && this.catalogEnv && !this.refreshingCatalog && Date.now() - (this.catalogRefreshedAt || 0) > 30000) {
      this.refreshCatalog();
    }
    if (!this.ready || this.busy || this.userTyping || this.inputTransaction || this.hookServer?.pending.size || this.questions.size || this.nativeConfirmation) return;
    this.pumping = true;
    try {
      if (this.pendingConfiguration && this.fullyIdle && !this.inFlightMessage) {
        const change = this.pendingConfiguration; this.pendingConfiguration = null;
        await this.reconfigure(change); return;
      }
      const entry = this.messages[0];
      if (!entry || this.inFlightMessage) return;
      this.messages.shift(); this.inFlightMessage = entry; this.ready = false;
      if (!this.saveQueue()) return;
      this.inputTransaction = true;
      try {
        const submitted = await this.executor.submitMessage(entry.text);
        if (submitted === false) throw new Error('native_input_write_failed');
        if (!this.unconfirmedIds?.has(entry.id)) {
          this.noteSubmittedInput(entry.text, entry.id, entry.isCommand, entry.fromSupervisor);
        }
      } catch {
        this.markDeliveryUncertain('native_input_write_failed');
        return;
      }
      finally { this.inputTransaction = false; this.flushTransactionTail(); }
      // Interruption or a fast native receipt can settle the intent during the async PTY write.
      if (this.inFlightMessage !== entry) return;
      // Receipts are confirmed by native USER_INPUT, never by echoing our own send.
      entry.timer = setTimeout(() => {
        if (this.inFlightMessage !== entry) return;
        this.markDeliveryUncertain('native_input_unconfirmed');
      }, 30000);
      entry.timer.unref?.();
    } finally { this.pumping = false; }
  }
  failQueued(reason) {
    for (const entry of this.messages.splice(0)) this.pendingEvents.push(entry.isCommand
      ? buildCommandResultEvent({ sessionId: this.sessionId, requestId: entry.id, command: /^\/([^\s]+)/.exec(entry.text)?.[1], accepted: false, reason })
      : { type: 'agent.message.result', provider: 'agy', messageId: entry.id,
          accepted: false, reason, deliveryState: 'unsent', rejectedMessage: entry.text });
    this.saveQueue();
  }
  markDeliveryUncertain(reason) {
    const entry = this.inFlightMessage;
    if (!entry) return;
    clearTimeout(entry.timer); this.inFlightMessage = null;
    if (entry.id) {
      (this.unconfirmedIds ||= new Set()).add(entry.id);
      this.submittedInputs = (this.submittedInputs || []).filter(submission =>
        submission.messageId !== entry.id || submission.compaction);
    }
    this.saveQueue();
    if (entry.isCommand) {
      if (isAgyCompactInput(entry.text) && reason !== 'native_input_interrupted') {
        this.pendingEvents.push(contextCompactionEvent('agy', 'unconfirmed', {
          commandName: 'compact', commandRequestId: entry.id,
        }));
      }
      return;
    }
    this.pendingEvents.push({ type: 'agent.message.result', provider: 'agy', messageId: entry.id,
      accepted: false, reason, deliveryState: 'uncertain', rejectedMessage: entry.text });
  }
  saveQueue() {
    if (this.queueUnavailable) return false;
    try { this.queueStore?.write(this.messages, this.inFlightMessage, this.confirmedIds || [], [...(this.unconfirmedIds || [])]); return true; }
    catch (error) {
      if (!this.queueUnavailable) this.pendingEvents.push({ type: 'agent.adapter.status', provider: 'agy', state: 'queue_unavailable', reason: error.message });
      this.queueUnavailable = true; return false;
    }
  }
  handleTerminalInput(data, executor = this.executor) {
    if (data.includes('\x03')) { this.onTerminalInput(data); executor?.interrupt(); return true; }
    const pending = this.hookServer?.pending.keys().next().value;
    if (this.inputTransaction || this.reconfiguring || (pending && this.localAttached)) {
      const replies = (this.terminalResponses ||= new TerminalResponseFilter()).push(data);
      if (replies) executor?.write(replies);
      // Keystrokes typed during a remote write/question transaction used to be
      // silently dropped — the user watches the editor echo nothing, then the
      // next input arrives missing those characters. Buffer plain-text input
      // (escape-bearing chunks may hold device replies already forwarded
      // above, so they still cannot be replayed safely) and flush it once the
      // transaction releases the keyboard.
      if (this.inputTransaction && !this.reconfiguring && !data.includes('\x1b')) {
        this.transactionTail = ((this.transactionTail || '') + data).slice(-8192);
      }
      if (this.inputTransaction || this.reconfiguring) return true;
    } else this.terminalResponses = null;
    if (pending && this.localAttached && !data.includes('\x03')) {
      // Approve what the hint advertises — the newest pending call is what the
      // user just read, not whichever queued first.
      const target = this.noticeCallId && this.hookServer.pending.has(this.noticeCallId) ? this.noticeCallId : pending;
      if (/^[yn]$/i.test(data)) this.resolveInteraction?.({ interactionId: target, responseId: `local-${target}`,
        action: data.toLowerCase() === 'y' ? 'allow' : 'deny', decisionSource: 'local_terminal' });
      // The native screen advertises `esc to cancel`; a bare Escape honors it.
      else if (data === '\x1b') this.resolveInteraction?.({ interactionId: target, responseId: `local-esc-${target}`,
        action: 'deny', decisionSource: 'local_terminal' });
      return true;
    }
    this.onTerminalInput(data);
    executor?.write(data); return true;
  }
  onTerminalInput(data) {
    if (!this.ownsTerminalInput()) return;
    const input = observeAgyLocalInput(this, data);
    // Capture the editor draft before the native submission clears it.
    if (input?.submitted && this.state === 'idle' && !this.busy) {
      const draft = agyEditorDraft(this.screenText);
      if (draft) this.noteSubmittedInput(draft);
    }
  }
  noteSubmittedInput(text, id, isCommand = false, fromSupervisor = false) {
    const createdAt = Math.floor(Date.now() / 1000);
    const compact = isAgyCompactInput(text);
    const compaction = compact ? { requestId: isCommand && id ? id : `agy-local-compact-${randomUUID()}` } : null;
    this.activeCompaction = compaction;
    const receiptEventId = compact ? null : `local-message-${id || randomUUID()}`;
    const commandName = isCommand ? /^\/([^\s]+)/.exec(text)?.[1] : null;
    const submissions = this.submittedInputs ||= [];
    if (compact) {
      this.submittedInputs = submissions.filter(submission => !submission.compaction?.phase);
    }
    this.submittedInputs.push({ text: compact ? '/compact' : text.trim(), createdAt, receiptEventId, messageId: id,
      nativeSessionId: this.nativeSessionId, commandName, requestId: isCommand ? id : null, compaction });
    if (this.submittedInputs.length > 16) this.submittedInputs.shift();
    if (receiptEventId) {
      this.ensureRewindTurnBaseline();
      if (this.rewindTurns.activeTurn()) {
        if (id) this.rewindTurns.assignMessageId(id);
      } else if (!isCommand && !fromSupervisor) {
        this.rewindTurns.beginTurn({ turnId: null, messageId: id || null });
      }
      this.pendingEvents.push({
        type: 'user.text', provider: 'agy', text, eventId: receiptEventId, createdAt,
        userTurnStarted: !isCommand && !fromSupervisor,
        ...(() => {
          if (!text.includes('[OriginRouter Attachment:')) return {};
          const attachments = collectTranscriptAttachments({
            text, context: this.attachmentContext?.(), messageId: receiptEventId,
          });
          return attachments.length ? { attachments } : {};
        })(),
        ...(commandName ? { commandName } : {}),
      });
    }
  }
  finishCompaction(phase) {
    const compact = this.activeCompaction;
    if (!compact || compact.phase) return;
    if (this.transcriptPath) {
      this.pendingEvents.push(...this.scanStructuredEvents());
      if (this.activeCompaction !== compact) return;
    }
    compact.phase = phase;
    compact.finishedAt = Math.floor(Date.now() / 1000);
    this.activeCompaction = null;
    this.publishCompactionOutcome(compact, this.pendingEvents);
  }
  publishCompactionOutcome(compact, events) {
    const { phase, finishedAt: createdAt, requestId, nativeStep } = compact;
    if (!phase) return;
    const event = Number.isInteger(nativeStep)
      ? agyCompactionOutcome(this.nativeSessionId, nativeStep, phase)
      : contextCompactionEvent('agy', phase, { commandName: 'compact' });
    if (Number.isInteger(nativeStep)) {
      try { saveAgyCompactionOutcome(this.historyStateDir, this.nativeSessionId, nativeStep, phase); }
      catch { /* Preserve live feedback if device storage is unavailable. */ }
    }
    events.push({ ...event, createdAt, commandRequestId: requestId, nativeStep });
  }
  onInterrupt({ markCompaction = true } = {}) {
    const wasBusy = this.busy;
    this.clearNoticeTimers();
    this.hookServer?.cancelAll();
    this.pendingHookTools.clear();
    this.approvedNativeTools = [];
    this.clearNativeConfirmation('user_interrupted');
    for (const entry of this.questions.values()) {
      entry.done?.(false);
      this.pendingEvents.push({ type: 'agent.permission.resolved', provider: 'agy', callId: entry.id, reason: 'user_interrupted' });
    }
    this.questions.clear(); this.busy = false;
    if (wasBusy) {
      this.fullyIdle = true;
      this.authoritativeTurnState = 'idle';
      this.lastStopIdleAt = Date.now();
      this.dbIdleSince = 0;
    }
    if (markCompaction) this.finishCompaction('aborted');
    if (markCompaction && this.inFlightMessage && !this.inFlightMessage.isCommand && this.transcriptPath) {
      this.pendingEvents.push(...this.scanStructuredEvents());
    }
    this.markDeliveryUncertain('native_input_interrupted');
    if (wasBusy) {
      this.pendingEvents.push({ type: 'agent.task.aborted', provider: 'agy', reason: 'user_interrupted' });
      this.onEventsReady?.();
    }
  }
  resolvePermission(payload) {
    const id = payload.interactionId || payload.callId;
    try {
      if (this.completedQuestions.delete(id)) return true;
      if (this.pendingTrustInteractionId && this.pendingTrustInteractionId === id) {
        this.pendingTrustInteractionId = null;
        const allow = payload.action === 'allow' || ['approved', 'approved_for_session'].includes(payload.decision);
        if (allow) {
          this.trustedLaunch = true;
          this.trustSubmitted = true;
          this.executor?.write('\r');
          Promise.resolve(this.onTrustWorkspace?.(this.cwd)).catch(() => {});
        } else {
          this.executor?.interrupt();
        }
        return true;
      }
      if (this.nativeConfirmation && this.nativeConfirmation.id === id) {
        const entry = this.nativeConfirmation;
        const allow = payload.action === 'allow' || ['approved', 'approved_for_session'].includes(payload.decision);
        return this.applyNativeConfirmation(entry.panel, allow ? 'allow' : 'deny', entry).then(ok => {
          if (!ok && this.nativeConfirmation === entry) {
            entry.id = null;
            this.failedNativeConfirmFingerprints.add(entry.fingerprint);
          }
          return ok;
        });
      }
      const entry = this.questions.get(id);
      if (entry) return this.answerQuestion(entry, payload);
      const action = payload.action || (['approved', 'approved_for_session'].includes(payload.decision) ? 'allow' : 'deny');
      const toolMeta = this.pendingHookTools.get(id);
      this.pendingHookTools.delete(id);
      const resolved = this.hookServer?.resolve(id, action) || false;
      if (resolved && action === 'allow' && toolMeta) {
        this.approvedNativeTools.push({ ...toolMeta, approvedAt: Date.now(), consumed: false });
        if (this.approvedNativeTools.length > 32) this.approvedNativeTools.splice(0, this.approvedNativeTools.length - 32);
      }
      return resolved;
    } finally { this.updateLocalNotice(); }
  }
  matchApprovedNativeTool(panel) {
    const now = Date.now();
    const compact = value => String(value || '').replace(/\s+/g, '');
    const normalizePath = value => {
      const trimmed = compact(value);
      if (trimmed.startsWith('~/') && this.home) return compact(join(this.home, trimmed.slice(2)));
      return trimmed.startsWith('~/') ? trimmed.slice(1) : trimmed;
    };
    const panelCmd = compact(panel.command);
    const panelPath = normalizePath(panel.filePath);
    const kindMatches = (name) => {
      if (panel.kind === 'command') return name === 'run_command';
      if (panel.kind === 'file_access') return ['read_file', 'write_file', 'edit_file'].includes(name);
      if (panel.kind === 'file_edit') return ['edit_file', 'write_file'].includes(name);
      if (panel.kind === 'file_create') return ['write_file', 'edit_file'].includes(name);
      return true;
    };
    for (const entry of this.approvedNativeTools) {
      if (entry.consumed || entry.epoch !== this.epoch || now - entry.approvedAt > 300_000) continue;
      if (!kindMatches(entry.name)) continue;
      if (panelPath) {
        const entryPath = normalizePath(entry.path);
        if (!entryPath) continue;
        if (entryPath !== panelPath && !entryPath.endsWith(panelPath) && !panelPath.endsWith(entryPath)) continue;
      }
      if (panelCmd) {
        const entryCmd = compact(entry.command);
        if (!entryCmd) continue;
        const probe = panelCmd.slice(0, 48);
        const entryProbe = entryCmd.slice(0, 48);
        if (!entryCmd.includes(probe) && !panelCmd.includes(entryProbe)) continue;
      }
      return entry;
    }
    return null;
  }
  clearNativeConfirmation(reason = 'native_panel_closed', { resolvedNatively = false } = {}) {
    const current = this.nativeConfirmation;
    if (!current) return;
    clearTimeout(current.timer);
    this.nativeConfirmation = null;
    if (!current.id) return;
    if (resolvedNatively) {
      this.completedQuestions.add(current.id);
      this.resolveInteraction?.({
        interactionId: current.id,
        responseId: `native-${current.id}`,
        action: 'cancel',
        decisionSource: 'native_terminal',
      });
    }
    this.pendingEvents.push({ type: 'agent.permission.resolved', provider: 'agy', callId: current.id, reason });
  }
  bridgeNativeConfirmation(panel) {
    if (!this.sessionId || !this.executor || this.disposed) return;
    const id = `${this.nativeSessionId || this.sessionId}:${this.epoch}:native-confirm-${++this.nativeConfirmSeq}`;
    const tool = panel.kind === 'command'
      ? { name: 'run_command', args: { CommandLine: panel.command || panel.body } }
      : panel.kind === 'file_access'
        ? { name: 'read_file', args: { Path: panel.filePath } }
        : panel.kind === 'file_edit'
          ? { name: 'edit_file', args: { Path: panel.filePath } }
          : panel.kind === 'file_create'
            ? { name: 'write_file', args: { Path: panel.filePath } }
            : { name: 'native_confirmation', args: { prompt: panel.prompt, detail: panel.body } };
    this.nativeConfirmation = { id, fingerprint: panel.fingerprint, panel, auto: false, applying: false, epoch: this.epoch, timer: null };
    this.pendingEvents.push(buildInteractionRequest({
      provider: 'agy',
      runtime: this.describe().runtime,
      sessionId: this.sessionId,
      interactionId: id,
      source: INTERACTION_SOURCES.PTY,
      kind: INTERACTION_KINDS.PERMISSION,
      title: panel.prompt,
      prompt: panel.reason || panel.filePath || panel.command || 'Review this Antigravity action before continuing.',
      payload: agyPermissionPayload(tool, this.cwd),
      containsSecret: toolInputContainsSecret(tool.args || {}),
      expiresAt: this.timeoutMs > 0 ? Math.floor((Date.now() + this.timeoutMs) / 1000) : null,
    }));
  }
  observeNativeConfirmation(text) {
    const panel = agyNativeConfirmationPanel(text);
    if (!panel) {
      this.failedNativeConfirmFingerprints.clear();
      if (this.nativeConfirmation && !this.nativeConfirmation.applying) {
        this.clearNativeConfirmation('answered_on_terminal', { resolvedNatively: true });
      }
      return;
    }
    if (!this.ownsTerminalInput() || this.reconfiguring || this.disposed || !this.executor) return;
    if (this.nativeConfirmation?.fingerprint === panel.fingerprint) {
      this.nativeConfirmation.panel = panel;
      return;
    }
    // Multi-chunk PTY repaints can refine wrapped command/path text during the
    // 40ms settle window before auto-confirm runs; update in place instead of
    // cancelling and burning the pending approval match.
    if (this.nativeConfirmation?.auto && !this.nativeConfirmation.applying && this.nativeConfirmation.panel?.kind === panel.kind) {
      this.nativeConfirmation.panel = panel;
      this.nativeConfirmation.fingerprint = panel.fingerprint;
      return;
    }
    if (this.nativeConfirmation) {
      this.clearNativeConfirmation('native_panel_changed', { resolvedNatively: true });
    }
    if (this.failedNativeConfirmFingerprints.has(panel.fingerprint)) return;
    const matched = this.matchApprovedNativeTool(panel);
    if (matched) {
      const entry = { id: null, fingerprint: panel.fingerprint, panel, auto: true, applying: false, epoch: this.epoch, timer: null, retries: 0, matched };
      this.nativeConfirmation = entry;
      entry.timer = setTimeout(() => { void this.autoConfirmNativePanel(entry); }, 40);
      entry.timer.unref?.();
      return;
    }
    this.bridgeNativeConfirmation(panel);
  }
  async autoConfirmNativePanel(entry) {
    if (this.disposed || this.nativeConfirmation !== entry || entry.epoch !== this.epoch || !this.ownsTerminalInput()) return;
    if (this.inputTransaction || this.reconfiguring) {
      if (entry.retries < 15) {
        entry.retries++;
        entry.timer = setTimeout(() => { void this.autoConfirmNativePanel(entry); }, 100);
        entry.timer.unref?.();
        return;
      }
      this.nativeConfirmation = null;
      this.bridgeNativeConfirmation(entry.panel);
      return;
    }
    const current = agyNativeConfirmationPanel(this.screenText);
    if (!current || current.fingerprint !== entry.fingerprint) {
      if (this.nativeConfirmation === entry) this.nativeConfirmation = null;
      return;
    }
    // Re-verify the settled modal still matches an unconsumed OriginRouter approval.
    const matched = this.matchApprovedNativeTool(current);
    if (!matched) {
      this.nativeConfirmation = null;
      this.bridgeNativeConfirmation(current);
      return;
    }
    // If the user already moved the native cursor off option 1 locally, respect
    // their manual selection instead of overriding it.
    if (current.options.some(o => o.cursor) && !current.yesOption.cursor) {
      this.nativeConfirmation = null;
      this.bridgeNativeConfirmation(current);
      return;
    }
    const ok = await this.applyNativeConfirmation(current, 'allow', entry);
    if (ok) {
      matched.consumed = true;
    } else if (this.nativeConfirmation === entry) {
      const stillOpen = agyNativeConfirmationPanel(this.screenText);
      this.nativeConfirmation = null;
      if (stillOpen && stillOpen.fingerprint === entry.fingerprint) {
        this.failedNativeConfirmFingerprints.add(entry.fingerprint);
        this.bridgeNativeConfirmation(stillOpen);
      }
    }
  }
  async applyNativeConfirmation(initialPanel, action, entry) {
    if (!this.ownsTerminalInput() || this.inputTransaction || this.reconfiguring || !this.executor || entry.epoch !== this.epoch) return false;
    const fingerprint = initialPanel.fingerprint;
    const active = () => !this.disposed && entry.epoch === this.epoch && this.nativeConfirmation === entry && this.ownsTerminalInput();
    const wait = (test, ms) => this.waitFor(test, ms, active);
    const write = key => {
      if (!active()) throw new Error('native_confirmation_no_longer_pending');
      this.executor.write(key);
    };
    this.inputTransaction = true;
    entry.applying = true;
    try {
      const panel = agyNativeConfirmationPanel(this.screenText);
      if (!panel || panel.fingerprint !== fingerprint) return true;
      const target = action === 'allow' ? panel.yesOption : panel.noOption;
      if (!target) return false;
      const cursor = panel.options.find(o => o.cursor)?.index;
      if (target.index !== 0 && !Number.isInteger(cursor)) return false;
      if (Number.isInteger(cursor) && cursor !== target.index) {
        const key = target.index < cursor ? '\x1b[A' : '\x1b[B';
        for (let n = 0; n < Math.abs(target.index - cursor); n++) {
          write(key);
          const expected = cursor + (target.index < cursor ? -1 : 1) * (n + 1);
          if (!await wait(() => {
            const next = agyNativeConfirmationPanel(this.screenText);
            return next && next.fingerprint === fingerprint && next.options.find(o => o.cursor)?.index === expected;
          }, 2000)) return false;
        }
      }
      write('\r');
      const cleared = await wait(() => agyNativeConfirmationPanel(this.screenText)?.fingerprint !== fingerprint, 5000);
      if (cleared && this.nativeConfirmation === entry) {
        clearTimeout(entry.timer);
        this.nativeConfirmation = null;
      }
      return cleared;
    } catch { return false; }
    finally {
      entry.applying = false;
      this.inputTransaction = false;
      this.flushTransactionTail();
      if (!this.disposed) this.observeScreen(this.screenText);
    }
  }
  onInteractionRegistered(request) {
    if (this.completedQuestions.has(request.interactionId)) this.resolveInteraction?.({ interactionId: request.interactionId,
      responseId: `native-${request.interactionId}`, action: 'submit', response: {}, decisionSource: 'native_terminal' });
  }
  async answerQuestion(entry, payload) {
    if (!this.ownsTerminalInput() || this.inputTransaction || entry.epoch !== this.epoch || !this.executor) return false;
    if (payload.action === 'cancel' || payload.action === 'deny') { this.executor.interrupt(); this.onInterrupt(); return true; }
    let answers;
    try { answers = entry.questions.map(q => questionSelection(q, payload.response?.answers?.[q.id])); }
    catch { return false; }
    this.inputTransaction = true;
    let timer;
    const confirmed = new Promise(resolve => { entry.done = resolve; });
    const active = () => !this.disposed && entry.epoch === this.epoch
      && this.questions.get(entry.id) === entry && this.ownsTerminalInput();
    const write = key => {
      if (!active()) throw new Error('native_question_no_longer_pending');
      this.executor.write(key);
    };
    const wait = (test, ms) => this.waitFor(test, ms, active);
    try {
      for (let i = 0; i < entry.questions.length; i++) {
        const q = entry.questions[i], answer = answers[i];
        const valid = () => { const p = questionPanel(this.screenText); return p && p.number === i + 1 && p.total === entry.questions.length && clean(p.question) === clean(q.question); };
        if (!await wait(valid)) return false;
        let panel = questionPanel(this.screenText);
        const move = async target => {
          panel = questionPanel(this.screenText);
          if (!panel || !valid()) throw new Error('question_panel_changed');
          const cursor = panel.options.find(o => o.cursor)?.index;
          if (!Number.isInteger(cursor)) throw new Error('question_cursor_unknown');
          const key = target < cursor ? '\x1b[A' : '\x1b[B';
          for (let n = 0; n < Math.abs(target - cursor); n++) {
            write(key);
            const expected = cursor + (target < cursor ? -1 : 1) * (n + 1);
            if (!await wait(() => valid() && questionPanel(this.screenText)?.options.find(o => o.cursor)?.index === expected, 2000)) throw new Error('question_cursor_unconfirmed');
          }
        };
        if (answer.other) {
          const other = panel.options.find(o => /Write-in/.test(o.label));
          if (!other) return false;
          await move(other.index); write('\r');
          // Native write-in UI is version-gated, and must actually be visible before text is written.
          if (!await wait(() => valid() && /Your answer:\s*/.test(this.screenText))) return false;
          write(answer.other); await sleep(50); write('\r');
        } else if (q.multiple) {
          for (let index = 0; index < q.options.length; index++) {
            panel = questionPanel(this.screenText);
            const option = panel?.options.find(o => o.index === index);
            if (!option || clean(option.label) !== clean(q.options[index].label)) return false;
            if (option.checked !== answer.indices.includes(index)) {
              await move(index); write(' ');
              if (!await wait(() => valid() && questionPanel(this.screenText)?.options.find(o => o.index === index)?.checked === answer.indices.includes(index), 2000)) return false;
            }
          }
          write('\r');
        } else { await move(answer.indices[0]); write('\r'); }
      }
      entry.expected = answers.map((a, i) => a.other || [...a.indices].sort((x, y) => x - y).map(n => clean(entry.questions[i].options[n].label)).join(', '));
      return await Promise.race([confirmed, new Promise(resolve => { timer = setTimeout(() => resolve(false), 30000); })]);
    } catch { return false; }
    finally {
      clearTimeout(timer); this.inputTransaction = false; entry.done = null;
      this.flushTransactionTail();
      // The native idle repaint may have arrived before the tool-result ACK.
      // Re-evaluate it after releasing keyboard ownership; no extra repaint is guaranteed.
      if (!this.disposed) this.observeScreen(this.screenText);
    }
  }
  completeQuestions() {
    if (!this.questions.size || !this.transcriptPath || !existsSync(this.transcriptPath) || statSync(this.transcriptPath).size > 32 * 1024 * 1024) return;
    const rows = agyTranscriptRows(readFileSync(this.transcriptPath, 'utf8'));
    for (const entry of this.questions.values()) {
      const row = rows.get(entry.step);
      if (!entry.post || !row || !['DONE', 'ERROR'].includes(row.status)) continue;
      if (row.status === 'ERROR' || entry.post.error) { this.closeQuestion(entry, false, 'native_question_failed'); continue; }
      if (entry.expected && !entry.expected.every((value, i) => {
        const answer = String(row.content || '').match(new RegExp(`(?:^|\\n)A${i + 1}: ([^\\n]*)`))?.[1];
        return answer != null && clean(answer) === clean(value);
      })) { this.closeQuestion(entry, false, 'native_answer_different'); continue; }
      this.questions.delete(entry.id);
      if (entry.done) entry.done(true);
      else { this.completedQuestions.add(entry.id); this.resolveInteraction?.({ interactionId: entry.id,
        responseId: `native-${entry.id}`, action: 'submit', response: {}, decisionSource: 'native_terminal' }); }
    }
  }
  closeQuestion(entry, accepted, reason) {
    if (!this.questions.delete(entry.id)) return;
    entry.done?.(accepted);
    this.pendingEvents.push({ type: 'agent.permission.resolved', provider: 'agy', callId: entry.id, reason });
  }
  // A planner or executor can use a different model on every call within
  // one Orchestrator session. Only use call metadata when no selection is known.
  get sessionModel() { return this.model || this.launchSelection?.model || this.invocationModel || null; }
  observeInvocationModel(model, { publish = true } = {}) {
    if (typeof model !== 'string' || !model.trim()) return;
    const previous = this.sessionModel;
    this.invocationModel = model.trim();
    if (publish && previous !== this.sessionModel) this.pendingEvents.push(this.modelStatusEvent(), this.effortStatusEvent());
  }
  modelStatusEvent(extra = {}) { return { type: 'agent.model.status', provider: 'agy', runtime: this.describe().runtime,
    sessionId: this.sessionId, model: this.sessionModel, modelProvider: null, source: 'native',
    modelControl: this.nativeMenus && this.models.length ? 'supported' : 'unsupported',
    availableModels: (Array.isArray(this.models) ? this.models : []).map(m => ({ ...m, provider: '', providerName: 'Antigravity' })),
    changeStrategy: 'restart_when_idle', ...extra }; }
  effortStatusEvent(extra = {}) {
    const variants = agyEffortVariants(this.models, this.sessionModel);
    // The model id carries its level ('gemini-4-hydrogen-high'). When the
    // catalog is empty the variants cannot be matched, but the level is still
    // known — report it for display even though switching stays unsupported.
    const effort = this.footerSelection?.effort || (!this.everInvoked && agyOption(this.args, '--effort')) || variants.find(v => v.model === this.sessionModel)?.effort
      || String(this.sessionModel || '').match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase()
      || this.launchSelection?.effort || null;
    return { type: 'agent.effort.status', provider: 'agy', runtime: this.describe().runtime,
      effort,
      effortControl: this.nativeMenus && variants.length ? 'supported' : 'unsupported',
      availableEfforts: variants.map(v => v.effort), changeStrategy: 'restart_when_idle', ...extra };
  }
  modeStatusEvent(extra = {}) {
    const enabled = this.nativeMenus && this.mode !== 'unknown';
    return { type: 'agent.mode.status', provider: 'agy', runtime: this.describe().runtime,
      mode: this.mode, modeControl: enabled ? 'supported' : 'unsupported', changeStrategy: 'restart_when_idle',
      availableModes: enabled ? [...new Set(['plan', 'accept-edits', ...(this.autoModeAvailable ? ['auto'] : [])])].map(id => ({ id, label: id })) : [], ...extra };
  }
  setMode(payload) {
    if (!this.modeStatusEvent().availableModes.some(m => m.id === payload.mode)) return this.rejectConfiguration({ kind: 'mode', requestId: payload.requestId }, 'mode_control_unsupported');
    return this.queueConfiguration({ mode: payload.mode, requestId: payload.requestId, kind: 'mode' });
  }
  setModel(payload) {
    if (payload.provider || !this.nativeMenus || !this.models.some(m => m.id === payload.model)) return this.rejectConfiguration({ kind: 'model', requestId: payload.requestId }, 'model_not_enabled');
    return this.queueConfiguration({ model: payload.model, requestId: payload.requestId, kind: 'model' });
  }
  setEffort(payload) {
    const variant = agyEffortVariants(this.models, this.sessionModel).find(v => v.effort === payload.effort);
    return variant && this.nativeMenus ? this.queueConfiguration({ model: variant.model, requestId: payload.requestId, kind: 'effort' })
      : this.rejectConfiguration({ kind: 'effort', requestId: payload.requestId }, 'effort_control_unsupported');
  }
  queueConfiguration(change) {
    if (this.pendingConfiguration || this.reconfiguring) return this.rejectConfiguration(change, 'native_configuration_in_progress');
    if (!this.nativeSessionId && (this.everInvoked || this.args.some(arg => arg === '-c' || arg === '--continue'))) return this.rejectConfiguration(change, 'native_conversation_not_ready');
    if ((!change.model || change.model === this.model) && (!change.mode || change.mode === this.mode)) {
      this.pendingEvents.push(this.configurationStatus(change, { requestId: change.requestId, accepted: true })); return true;
    }
    this.pendingConfiguration = change;
    this.pendingEvents.push(this.configurationStatus(change,
      { requestId: change.requestId, accepted: null, reason: 'restart_when_idle' }));
    void this.pump(); return true;
  }
  async reconfigure(change) {
    this.reconfiguring = true;
    try {
      this.hookServer.close();
      this.pendingHookTools.clear();
      this.approvedNativeTools = [];
      this.clearNativeConfirmation('reconfigured');
      await this.openBroker();
      // Only pass a model id back to the CLI. A footer can carry a display
      // name before the catalog arrives, and a worker id is never a selection.
      const targetModel = change.model || (this.footerSelection ? this.footerSelection.model : this.model);
      this.args = replaceAgyFlags(this.args, { conversation: this.nativeSessionId, model: targetModel, effort: null,
        ...(change.mode ? { mode: change.mode } : {}) });
      this.launchSelection = agyLaunchSelection(this.args, this.home, this.cwd);
      this.model = null; this.invocationModel = null; this.busy = false;
      this.authoritativeTurnState = 'idle'; this.lastStopIdleAt = 0; this.dbIdleSince = 0;
      const started = await this.executor.restart(this.buildLaunch());
      this.pendingEvents.push({ type: 'agent.process.restarted', provider: 'agy', pid: started.pid, epoch: this.epoch });
      const accepted = await this.waitFor(() => this.ready && (!targetModel || this.model === targetModel) && (!change.mode || this.mode === change.mode), 30000);
      this.pendingEvents.push(this.configurationStatus(change,
        { requestId: change.requestId, accepted, reason: accepted ? null : 'native_configuration_unconfirmed' }));
    } catch (error) {
      this.pendingEvents.push(this.configurationStatus(change,
        { requestId: change.requestId, accepted: false, reason: error.message }));
    } finally { this.reconfiguring = false; this.transactionTail = ''; }
  }
  configurationStatus(change, extra) {
    return (change.kind === 'mode' ? this.modeStatusEvent : change.kind === 'effort' ? this.effortStatusEvent : this.modelStatusEvent).call(this, extra);
  }
  rejectConfiguration(change, reason) {
    this.pendingEvents.push(this.configurationStatus(change, { requestId: change.requestId, accepted: false, reason })); return false;
  }
  getTranscriptPath() { return this.transcriptPath; }
  readConversationHistory(options) {
    return readAgyConversationHistory(this.transcriptPath, { ...options, stateDir: this.historyStateDir, attachmentContext: this.attachmentContext?.(), nativeSessionId: this.nativeSessionId });
  }
  scanStructuredEvents() {
    this.observeConversationLog();
    if (this.switchTarget) return this.pendingEvents.splice(0);
    this.completeQuestions();
    this.reconcileNativeRunState();
    const events = this.pendingEvents.splice(0);
    if (this.transcriptPath && existsSync(this.transcriptPath)) {
      try {
        const stat = statSync(this.transcriptPath);
        const stamp = `${stat.mtimeMs}:${stat.size}`;
        const pending = this.pendingPlannerText ??= new Map();
        const unchanged = stamp === this.transcriptStamp;
        if ((unchanged && !pending.size) || stat.size > 32 * 1024 * 1024) return events;
        const bytes = unchanged ? null : readFileSync(this.transcriptPath);
        if (bytes && this.baselinePending) this.seedTranscript(bytes, stat);
        const items = unchanged ? Array.from(pending.values(), x => x.item) : agyTranscriptItems(bytes.toString('utf8'), {
          includeToolStarts: false, nativeSessionId: this.nativeSessionId,
          attachmentContext: this.attachmentContext?.(), transcriptPath: this.transcriptPath,
        });
        if (!unchanged && pending.size) {
          const present = new Set(items.filter(item => item.omission).map(item => `${this.nativeSessionId}:${item.id}`));
          for (const id of pending.keys()) if (!present.has(id)) pending.delete(id);
        }
        this.baselinePending = false;
        this.transcriptStamp = stamp;
        const reader = plannerTextReader(this.transcriptPath, this.nativeSessionId);
        try {
          for (const item of items) {
            const id = `${this.nativeSessionId}:${item.id}`, fingerprint = JSON.stringify(item);
            if (this.seen.get(id) === fingerprint) continue;
            let text = item.text, sourceIncomplete = false, bodyRef;
            if (item.omission) {
              const complete = reader.read(item.nativeStep, item.omission);
              const firstSeen = pending.get(id)?.since ?? Date.now();
              if (complete === null && Date.now() - firstSeen < 1500 && pending.size < 32) {
                pending.set(id, { since: firstSeen, item });
                continue;
              }
              sourceIncomplete = complete === null;
              if (complete !== null) {
                // An unusually large restored reply must still pass through the
                // wrapper's bounded local event POST. History owns its full text.
                ({ text, bodyRef } = projectHistoryItem({ role: 'assistant', messageId: id, text: complete }));
              }
            }
            pending.delete(id);
            this.seen.set(id, fingerprint);
            const createdAt = Math.floor(Date.parse(item.createdAt) / 1000) || undefined;
            const input = item.role === 'user' ? item.text.trim()
              : item.event?.phase === 'submitted' && item.event?.commandName === 'compact' ? '/compact' : null;
            const submissions = this.submittedInputs || [];
            const matches = submission => (!submission.nativeSessionId || submission.nativeSessionId === this.nativeSessionId)
              && submission.text === input && createdAt >= submission.createdAt - 1 && createdAt <= submission.createdAt + 30;
            const inFlight = this.inFlightMessage;
            const trackedFlight = inFlight && submissions.some(candidate => candidate.messageId === inFlight.id);
            const matchIndex = input === null ? -1 : submissions.findIndex(matches);
            const submission = matchIndex < 0 ? null : submissions.splice(matchIndex, 1)[0];
            const flightInput = isAgyCompactInput(inFlight?.text) ? '/compact' : inFlight?.text.trim();
            if (input !== null && flightInput === input &&
                (submission ? submission.messageId === inFlight.id : !trackedFlight)) {
              const message = this.inFlightMessage; clearTimeout(message.timer); this.inFlightMessage = null;
              if (message.id) this.confirmedIds = [...(this.confirmedIds || []), message.id].slice(-128);
              this.saveQueue();
              if (!message.isCommand) events.push({ type: 'agent.message.result', provider: 'agy', messageId: message.id, accepted: true });
            }
            const compact = submission?.compaction;
            if (compact) {
              compact.nativeStep = item.nativeStep;
              compact.operationId = item.event.operationId;
            }
            if (this.activeCompaction?.operationId === item.event?.operationId && item.event?.operationId &&
                ['completed', 'failed'].includes(item.event.phase)) {
              this.activeCompaction = null;
            }
            const requestId = compact?.requestId ?? submission?.requestId;
            events.push({ ...(item.event || { type: item.role === 'user' ? 'user.text' : 'agent.text', text,
              ...(sourceIncomplete ? { sourceIncomplete: true } : {}), ...(bodyRef ? { bodyRef } : {}),
              ...(item.attachments?.length ? { attachments: item.attachments } : {}) }),
              provider: 'agy', eventId: id, createdAt, nativeStep: item.nativeStep,
              ...(submission?.receiptEventId ? { receiptEventId: submission.receiptEventId } : {}),
              ...(requestId ? { commandRequestId: requestId } : {}),
              ...(submission?.commandName ? { commandName: submission.commandName } : {}) });
            if (compact?.phase) this.publishCompactionOutcome(compact, events);
          }
        } finally { reader.close(); }
      } catch { /* A partial write is retried on the next scan. */ }
    }
    return events;
  }
  cleanup() {
    this.disposed = true; this.catalogRequest?.abort(); clearInterval(this.pumpTimer); clearTimeout(this.inFlightMessage?.timer);
    this.clearNoticeTimers();
    this.onInterrupt({ markCompaction: false }); this.hookServer?.close(); this.screen?.dispose();
    // A failed binding or write can leave either durable queue referencing these files.
    if (this.queueUnavailable) return;
    this.failQueued('session_stopped');
    if (this.queueUnavailable) return;
  }
}
