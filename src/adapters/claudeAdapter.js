import { buildPtyPromptText } from "../attachments/attachmentDelivery.js";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareSemver } from "../update/semver.js";
import { NativeTerminalScreen } from "../utils/nativeTerminalScreen.js";
import { runCapture } from "../utils/detect.js";
import { claudeSessionsDir } from "../local/claudeLiveSessions.js";
import { TerminalAdapter } from "./terminalAdapter.js";
import { startClaudeHookServer } from "./claude/hookServer.js";
import { permissionRequestIdentity, permissionRequestToolDigest } from "./claude/hookIdentity.js";
import { cleanupClaudeHookSettings, generateClaudeHookSettings } from "./claude/hookSettings.js";
import { ClaudeJsonlScanner, getClaudeProjectPath } from "./claude/jsonlScanner.js";
import {
  buildInteractionRequest,
  INTERACTION_KINDS,
  permissionEventToInteraction,
  INTERACTION_SOURCES,
} from "../runtime/agentInteractionContract.js";
import {
  agentInteractionExpiresAt,
  agentInteractionGraceMs,
  agentInteractionTimeoutMsFromConfig,
} from "../config/agentInteractionTimeout.js";
import { readClaudeConversationHistory } from "../runtime/claudeConversationHistory.js";
import { CLAUDE_PTY_EFFORT_LEVELS } from "../runtime/agentEffort.js";
import { clampReasoningEffortInBody } from "../runtime/agentModelRewrite.js";
import { readerEffortLevels } from "../runtime/modelEffortCatalog.js";
import { getStateDir, readConfig } from "../persistence/state.js";
import { TerminalResponseFilter } from '../utils/terminalResponses.js';
import { createRewindTurnTracker, countTranscriptTurns } from '../rewind/turnTracker.js';

const CLAUDE_NATIVE_MODES = Object.freeze([
  { id: "default", label: "Default" },
  { id: "acceptEdits", label: "Accept edits" },
  { id: "plan", label: "Plan" },
  { id: "auto", label: "Auto" },
  { id: "dontAsk", label: "Don't ask" },
  { id: "bypassPermissions", label: "Bypass permissions" },
]);
const CLAUDE_HTTP_PRE_TOOL_USE_VERSION = "2.1.296";

// Claude Code exposes --permission-mode only at process start. Interactive
// sessions can still cycle the modes through Shift+Tab. OriginRouter drives
// that native control one step at a time and requires a Hook ACK before it
// sends another key, so a UI/version mismatch cannot turn into blind input.
//
// "auto" is deliberately absent. Every session this adapter starts carries
// `disableAutoMode: "disable"` in its --settings file (see
// claude/hookSettings.js), which takes auto out of Claude Code's own Shift+Tab
// cycle. Advertising it here would offer the App a mode the terminal can never
// reach, and every attempt would end in `mode_not_reachable`. The native list
// above keeps the id so an incoming `agent.mode.set` for it still normalizes
// and reports a clean rejection instead of an unknown value.
const CLAUDE_REMOTE_MODE_IDS = new Set([
  "default",
  "acceptEdits",
  "plan",
]);
const CLAUDE_SHIFT_TAB = "\x1b[Z";
const DEFAULT_MODE_CHANGE_TIMEOUT_MS = 3_000;
const DEFAULT_MODE_CHANGE_MAX_STEPS = 8;
const DEFAULT_MODE_OUTPUT_SETTLE_MS = 160;

// Claude Code's TUI owns the reasoning effort of a running session. The
// `/effort` command opens a slider over the levels the model offers; the
// arrow keys move it, `s` applies the level to this session only, and
// `Enter` applies it as the default for new sessions as well.
//
// OriginRouter drives the session-only path. The other one writes
// `effortLevel` into the reader's own `~/.claude/settings.json`, and the
// level of one session is not the reader's business.
//
// The levels are the ones the slider offers, in the order it offers them.
// A level the slider does not have is a level the runtime cannot take, so
// the list is the slider's list and nothing else.
const CLAUDE_EFFORT_LEVELS = Object.freeze([
  ...CLAUDE_PTY_EFFORT_LEVELS,
]);
const CLAUDE_EFFORT_LEFT = "\x1b[D";
const CLAUDE_EFFORT_RIGHT = "\x1b[C";
const DEFAULT_EFFORT_CHANGE_TIMEOUT_MS = 5_000;
// The slider needs a moment to move its marker between two presses; the
// keys themselves are written in one go.
const EFFORT_KEY_SETTLE_MS = 140;
// Read per request rather than captured once at import, so
// `originrouter config set agent.interactionTimeoutMs` takes effect on the
// next permission without restarting the daemon. See
// config/agentInteractionTimeout.js for what 0 means.
const claudeInteractionExpiresAt = () =>
  agentInteractionExpiresAt(agentInteractionTimeoutMsFromConfig(readConfig()));

function normalizeClaudeMode(value) {
  const mode = safeText(value, 32);
  if (mode === "manual") return "default";
  return CLAUDE_NATIVE_MODES.some((item) => item.id === mode) ? mode : "";
}

// The mode the session starts in, as far as Claude Code will actually honour
// it. `--permission-mode auto` cannot stick: our --settings file pins
// `disableAutoMode`, and Claude Code answers that combination by rewriting the
// startup mode to "default" (telemetry trigger `auto_gate_denied`). Reporting
// "auto" here would show a mode the terminal is not in until the SessionStart
// hook corrects it, so the floor is applied at the point the argument is read.
function floorUnavailablePermissionMode(mode) {
  return mode === "auto" ? "default" : mode;
}

function initialPermissionMode(args) {
  for (let index = 0; index < args.length; index += 1) {
    const value = String(args[index] || "");
    if (value === "--permission-mode" && index + 1 < args.length) {
      return floorUnavailablePermissionMode(normalizeClaudeMode(args[index + 1]));
    }
    if (value.startsWith("--permission-mode=")) {
      return floorUnavailablePermissionMode(
        normalizeClaudeMode(value.slice("--permission-mode=".length)),
      );
    }
    if (value === "--dangerously-skip-permissions") {
      return "bypassPermissions";
    }
  }
  return "default";
}

function cleanTerminalText(value) {
  return String(value || "")
    .replace(/\x1b\][^\u0007]*(?:\u0007|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .toLowerCase();
}

function modeFromTerminalText(value) {
  const text = cleanTerminalText(value);
  const candidates = [
    ["plan", /plan.{0,24}mod.{0,12}on.{0,40}shift.{0,12}tab/gis],
    ["auto", /auto.{0,24}mod.{0,12}on.{0,40}shift.{0,12}tab/gis],
    ["acceptEdits", /accept.{0,30}ed.{0,8}on.{0,40}shift.{0,12}tab/gis],
  ];
  let observed = "";
  let observedAt = -1;
  for (const [mode, pattern] of candidates) {
    for (const match of text.matchAll(pattern)) {
      if ((match.index ?? -1) > observedAt) {
        observed = mode;
        observedAt = match.index ?? -1;
      }
    }
  }
  return observed;
}

function safeText(value, maxLength = 512) {
  return String(value || "").slice(0, maxLength);
}

// The terminal writes its words with cursor jumps between them, so the text
// that reaches us has no spaces in it: "seteffortleveltomax". Every match
// below is made against the squashed text.
function claudeHookInteractionId(callId, attemptId) {
  if (attemptId == null) return callId;
  const suffix = `-a${attemptId}`;
  const base = String(callId).replace(/[^A-Za-z0-9_-]/g, "_");
  return base.slice(0, Math.min(170, 191 - suffix.length)) + suffix;
}

function squashTerminalText(value) {
  return cleanTerminalText(value).replace(/\s+/g, "");
}

// The badge the TUI keeps in its header: "● high · /effort".
//
// The badge is also the capability. A Claude Code without the effort
// feature does not draw it, so a session whose badge never appeared has no
// effort control to offer — and a CLI that has the badge has the slider
// too, because they are the same feature.
//
// The terminal writes the badge two ways: "● high · /effort" when the
// session starts and "◉xhigh·/effort" when the level changes, so the level
// is read from the word in front of the separator. Only a word that is one
// of the levels counts: the terminal also writes "Max effort · /effort to
// change", which is a sentence about the cap and not a level.
function effortBadgeFromTerminalText(value) {
  const text = squashTerminalText(value);
  let badge = "";
  for (const match of text.matchAll(/([a-z]+)[·:•]\/effort/g)) {
    if (!CLAUDE_EFFORT_LEVELS.includes(match[1])) continue;
    badge = match[1];
  }
  return badge;
}

// The line the TUI prints after it applied a level:
// "Set effort level to max (this session only)".
function effortAppliedFromTerminalText(value) {
  const text = squashTerminalText(value);
  let applied = "";
  for (const match of text.matchAll(
    /seteffortlevelto(low|medium|high|xhigh|max)/g,
  )) {
    applied = match[1];
  }
  return applied;
}

// What the terminal says after a level was applied.
//
// Two ways, and either is the terminal's own word that the change landed:
// the header repaints its badge with the new level ("◉xhigh·/effort"), and
// on some paths a line says so ("Set effort level to xhigh (this session
// only)"). The badge comes first because it is the one that is always
// drawn.
function effortLandedFromTerminalText(value) {
  const text = squashTerminalText(value);
  let latest = null, at = -1;
  for (const match of text.matchAll(/([a-z]+)[·:•]\/effort|seteffortlevelto(low|medium|high|xhigh|max)/g)) {
    const level = match[2] || match[1];
    if (CLAUDE_EFFORT_LEVELS.includes(level) && match.index > at) { latest = level; at = match.index; }
  }
  return latest;
}

// The slider's own footer: "←/→ to adjust · Enter to confirm · s for this
// session only". It is what says the slider opened.
function effortSliderFromTerminalText(value) {
  const text = squashTerminalText(value);
  return /toadjust/.test(text) && /confirm|forthissessiononly/.test(text) ? true : null;
}

// The levels the slider offers, read from the line it draws them on:
// "low     medium     high     xhigh      max".
//
// The list is the model's own: a model that cannot take a level does not
// have it in its slider, and a level the runtime cannot take is a row that
// fails when it is tapped. The words are read as one run because the
// terminal draws them with the spaces between them collapsed.
//
// The longest run is the slider's line of levels. A run of one word is a
// word somewhere else on the screen — the badge, a sentence about the cap —
// and is not a list.
function effortLevelsFromTerminalText(value) {
  const text = squashTerminalText(value);
  let levels = [];
  for (const match of text.matchAll(/(?:low|medium|high|xhigh|max)+/g)) {
    const split = [];
    let rest = match[0];
    while (rest.length) {
      const level = CLAUDE_EFFORT_LEVELS.find((item) => rest.startsWith(item));
      if (!level) break;
      split.push(level);
      rest = rest.slice(level.length);
    }
    if (split.length >= levels.length) levels = split;
  }
  return levels;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function schemaContainsSecret(value) {
  if (!value || typeof value !== "object") return false;
  if (value.writeOnly === true || value.format === "password") return true;
  return Object.values(value).some(schemaContainsSecret);
}

export function mapClaudeHookEvent(payload = {}) {
  const eventName = safeText(payload.hook_event_name || payload.hookEventName, 64);
  if (!eventName) return null;
  // MessageDisplay is a presentation hook that can transform or hide an
  // assistant message immediately before Claude Code paints it. The actual
  // assistant content is already emitted through the transcript/SDK stream,
  // so projecting this hook as a second conversation event creates one
  // meaningless "Claude displayed a message" row per rendered response.
  if (eventName === "MessageDisplay") return null;
  if (eventName === "Stop") {
    return {
      type: "agent.task.complete",
      provider: "claude",
      status: "complete",
      reason: safeText(payload.reason, 512),
    };
  }
  if (eventName === "StopFailure") {
    return {
      type: "agent.task.aborted",
      provider: "claude",
      status: "error",
      reason: safeText(payload.error || payload.reason, 4096),
      ...(payload.error_details ? { errorDetails: safeText(payload.error_details, 2048) } : {}),
    };
  }
  if (eventName === "UserPromptSubmit") {
    return {
      type: "agent.task.started",
      provider: "claude",
      id: safeText(payload.prompt_id || payload.uuid || payload.session_id, 128),
    };
  }
  if (eventName === "SubagentStart" || eventName === "SubagentStop") {
    const lifecycleId = safeText(
      payload.task_id || payload.agent_id || payload.tool_use_id,
      195,
    );
    const phase = eventName === "SubagentStart" ? "started" : "completed";
    return {
      type: `agent.subagent.${phase}`,
      provider: "claude",
      summary: phase === "started"
        ? "Claude started a subagent"
        : "Claude subagent completed",
      lifecycleId,
      taskId: safeText(payload.task_id, 195),
      agentId: safeText(payload.agent_id, 195),
      parentAgentId: safeText(payload.parent_agent_id, 195),
      delegationId: lifecycleId,
      delegationDetected: true,
      ...(lifecycleId
        ? { eventId: `claude_subagent_${lifecycleId}_${phase}` }
        : {}),
      metadata: {
        agent_type: safeText(payload.agent_type, 128),
        task_subject: safeText(payload.task_subject || payload.subject, 512),
      },
    };
  }
  const activity = ({
    SessionEnd: "session_end",
    PreCompact: "context_compacting",
    PostCompact: "context_compacted",
    Notification: "notification",
    TeammateIdle: "teammate_idle",
    TaskCreated: "background_task_created",
    TaskCompleted: "background_task_completed",
    ConfigChange: "config_changed",
    WorktreeCreate: "worktree_created",
    WorktreeRemove: "worktree_removed",
    InstructionsLoaded: "instructions_loaded",
    CwdChanged: "cwd_changed",
    FileChanged: "file_changed",
    PermissionDenied: "permission_denied",
    Setup: "setup",
    UserPromptExpansion: "user_prompt_expanded",
    ElicitationResult: "elicitation_completed",
  })[eventName];
  if (!activity) return null;
  const summary = ({
    SessionEnd: "Claude session is ending",
    PreCompact: "Claude is compacting context",
    PostCompact: "Claude compacted the conversation context",
    Notification: safeText(payload.message || payload.text, 512) || "Claude notification",
    TeammateIdle: "Claude teammate is idle",
    TaskCreated: "Claude background task created",
    TaskCompleted: "Claude background task completed",
    ConfigChange: "Claude configuration changed",
    WorktreeCreate: "Claude created a worktree",
    WorktreeRemove: "Claude removed a worktree",
    InstructionsLoaded: "Claude loaded instructions",
    CwdChanged: "Claude working directory changed",
    FileChanged: "Claude observed a file change",
    PermissionDenied: "Claude denied a permission request",
    Setup: "Claude session setup updated",
    UserPromptExpansion: "Claude expanded a user prompt",
    ElicitationResult: `Claude MCP input ${safeText(payload.action, 32) || "completed"}`,
  })[eventName];
  const hookIdentity = safeText(
    payload.uuid
      || payload.message_id
      || payload.tool_use_id
      || payload.task_id
      || payload.agent_id,
    128,
  );
  return {
    type: "agent.activity",
    provider: "claude",
    activity,
    visibility: ["PreCompact", "PostCompact"].includes(eventName)
      ? "status"
      : [
          "Notification",
          "ConfigChange",
          "InstructionsLoaded",
          "CwdChanged",
          "FileChanged",
          "Setup",
          "UserPromptExpansion",
          "ElicitationResult",
        ].includes(eventName)
        ? "diagnostic"
        : "timeline",
    ...(hookIdentity
      ? { eventId: `claude_hook_${eventName}_${hookIdentity}` }
      : {}),
    ...((eventName === "SubagentStart" || eventName === "SubagentStop")
      ? {
          taskId: safeText(payload.task_id, 195),
          agentId: safeText(payload.agent_id, 195),
          parentAgentId: safeText(payload.parent_agent_id, 195),
          delegationId: safeText(payload.task_id || payload.agent_id, 195),
          delegationDetected: true,
        }
      : {}),
    summary,
    detail: safeText(payload.error || payload.reason, 4096),
    metadata: {
      hook_event: eventName,
      ...(eventName === "PreCompact" ? { trigger: safeText(payload.trigger, 32) } : {}),
      source: safeText(payload.source, 64),
      notification_type: safeText(payload.notification_type, 64),
      task_id: safeText(payload.task_id, 128),
      task_subject: safeText(payload.task_subject || payload.subject, 512),
      agent_id: safeText(payload.agent_id, 128),
      agent_type: safeText(payload.agent_type, 128),
      file_path: safeText(payload.file_path, 1024),
      cwd: safeText(payload.cwd, 1024),
      worktree_path: safeText(payload.worktree_path, 1024),
      permission_mode: safeText(payload.permission_mode, 32),
      elicitation_id: safeText(payload.elicitation_id, 128),
      mcp_server_name: safeText(payload.mcp_server_name, 128),
      action: safeText(payload.action, 32),
    },
  };
}

export class ClaudeAdapter extends TerminalAdapter {
  constructor({
    args = [],
    cwd = process.cwd(),
    hookServerFactory,
    modeChangeTimeoutMs = DEFAULT_MODE_CHANGE_TIMEOUT_MS,
    modeChangeMaxSteps = DEFAULT_MODE_CHANGE_MAX_STEPS,
    modeOutputSettleMs = DEFAULT_MODE_OUTPUT_SETTLE_MS,
  } = {}) {
    super({ command: "claude", args });
    this.kind = "claude";
    this.cwd = cwd;
    this.projectPath = getClaudeProjectPath(cwd);
    this.scanner = new ClaudeJsonlScanner({ transcriptPath: null, startedAt: Date.now() });
    // Stage 8.9: optional hookServerFactory for tests. Default is the
    // production startClaudeHookServer. Tests pass a fake to avoid
    // spinning a real HTTP listener.
    this.hookServerFactory = hookServerFactory || startClaudeHookServer;
    this.rewindObserver = null;
    this.repoRadar = null;
    this.hookServer = null;
    this.hookSettingsPath = null;
    // Transport override written into the --settings file at beforeStart().
    // Set by the session once the route is resolved (setSettingsOverride);
    // stays null under --native-config, and for an inherited route.
    this.settingsOverride = null;
    this.pendingEvents = [];
    // Captured at beforeStart() from the session context. The hook
    // server and event mapper never see sessionId; we enrich here.
    this.sessionId = null;
    this.pendingInteractionInputs = new Map();
    // Ask identity -> interactionId. `pendingInteractionInputs` is keyed by interaction id,
    // which is what the App sends back when a card is answered; this index is
    // what lets a `PostToolUse` / `PermissionDenied` find that same request
    // again. Claude Code only puts `tool_use_id` on the outcome events, never
    // on `PermissionRequest`, so the two cannot be joined on it.
    this.pendingInteractionIdsByIdentity = new Map();
    this.currentMode = initialPermissionMode(args);
    this.modeControl = this.isNonInteractive(args) ? "unsupported" : "supported";
    this.modeChangeTimeoutMs = Math.max(10, Number(modeChangeTimeoutMs) || DEFAULT_MODE_CHANGE_TIMEOUT_MS);
    this.modeChangeMaxSteps = Math.max(1, Number(modeChangeMaxSteps) || DEFAULT_MODE_CHANGE_MAX_STEPS);
    this.modeOutputSettleMs = Math.max(10, Number(modeOutputSettleMs) || DEFAULT_MODE_OUTPUT_SETTLE_MS);
    this.modeChangeWaiter = null;
    this.modeOutputBuffer = "";
    this.modeOutputTimer = null;
    // The reasoning effort of the session. `currentEffort` is the level the
    // terminal says the session is on, and `effortControl` says whether the
    // session has a control at all — which the terminal's own effort badge
    // decides, not this file.
    this.currentEffort = null;
    // Unsupported until the terminal's own effort badge proves the CLI has
    // the feature; a headless run never draws one.
    this.effortControl = "unsupported";
    // The levels this session can be put on. The terminal's whole
    // vocabulary until its own slider says which of them this model takes.
    this.effortLevels = [...CLAUDE_EFFORT_LEVELS];
    this.effortOutputBuffer = "";
    this.effortWaiter = null;
    this.taskActive = false;
    this.sessionReady = false;
    this.nativeSessionState = null;
    this.authoritativeTurnState = "idle";
    this.activeBackgroundTasks = 0;
    this.runningSubagents = new Set();
    this.lastIdleAt = 0;
    this.rewindTurns = createRewindTurnTracker();
    this.rewindTurnBaselineLoaded = false;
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

  beginRewindTurn({ turnId = null, messageId = null } = {}) {
    return this.rewindTurns.beginTurn({ turnId, messageId });
  }

  ensureRewindTurnBaseline() {
    if (this.rewindTurnBaselineLoaded) return;
    this.rewindTurnBaselineLoaded = true;
    const path = this.rewindBaselineTranscriptPath || this.getTranscriptPath?.() || '';
    const existing = countTranscriptTurns('claude', path);
    if (existing > 0) this.rewindTurns.reset({ initialIndex: existing });
  }

  availableModes() {
    const modes = CLAUDE_NATIVE_MODES.filter((item) =>
      CLAUDE_REMOTE_MODE_IDS.has(item.id),
    );
    if (
      this.args.includes("--allow-dangerously-skip-permissions") ||
      this.args.includes("--dangerously-skip-permissions") ||
      this.currentMode === "bypassPermissions"
    ) {
      modes.push(
        CLAUDE_NATIVE_MODES.find((item) => item.id === "bypassPermissions"),
      );
    }
    return modes.filter(Boolean);
  }

  modeStatusEvent({ accepted, reason, requestId } = {}) {
    return {
      type: "agent.mode.status",
      provider: "claude",
      runtime: "claude-pty",
      mode: this.currentMode,
      modeControl: this.modeControl,
      availableModes: this.availableModes(),
      ...(accepted == null ? {} : { accepted: Boolean(accepted) }),
      ...(reason ? { reason: safeText(reason, 128) } : {}),
      ...(requestId ? { requestId: safeText(requestId, 96) } : {}),
    };
  }

  observeMode(value) {
    const mode = normalizeClaudeMode(value);
    if (!mode) return false;
    const changed = mode !== this.currentMode;
    this.currentMode = mode;
    if (changed) this.pendingEvents.push(this.modeStatusEvent());
    const waiter = this.modeChangeWaiter;
    if (waiter && mode !== waiter.previousMode) {
      if (this.modeOutputTimer) clearTimeout(this.modeOutputTimer);
      this.modeOutputTimer = null;
      clearTimeout(waiter.timer);
      this.modeChangeWaiter = null;
      waiter.resolve(mode);
    }
    return changed;
  }

  waitForModeChange(previousMode) {
    return new Promise((resolve) => {
      if (this.modeOutputTimer) clearTimeout(this.modeOutputTimer);
      this.modeOutputTimer = null;
      this.modeOutputBuffer = "";
      const timer = setTimeout(() => {
        if (this.modeChangeWaiter?.resolve === resolve) {
          this.modeChangeWaiter = null;
        }
        resolve(null);
      }, this.modeChangeTimeoutMs);
      this.modeChangeWaiter = { previousMode, resolve, timer };
    });
  }

  handleOutput(data) {
    // The effort badge and the line that confirms an applied level are read
    // from every repaint, not only while a change is pending: the badge is
    // how the session learns the level it is on, and it is redrawn whenever
    // the terminal repaints.
    this.screen?.write(data);
    this.observeEffortInOutput(data);
    if (!this.modeChangeWaiter) return [];
    this.modeOutputBuffer = `${this.modeOutputBuffer}${data}`.slice(-12_000);
    const observed = modeFromTerminalText(this.modeOutputBuffer);
    if (observed && observed !== this.modeChangeWaiter.previousMode) {
      this.observeMode(observed);
      return [];
    }
    const footer = cleanTerminalText(this.modeOutputBuffer);
    const footerCount = (footer.match(/for\s*agents|foragents/gi) || []).length;
    const defaultFooter = /for\s*shortcuts|forshortcuts/i.test(footer);
    if (!defaultFooter && footerCount === 0) return [];
    // Claude removes the mode badge when it returns to Default. A redraw may
    // first contain the previous badge and then the badge-free footer, so two
    // footer occurrences confirm that transition without guessing from time.
    if (observed && !defaultFooter && footerCount < 2) return [];
    if (this.modeOutputTimer) clearTimeout(this.modeOutputTimer);
    this.modeOutputTimer = setTimeout(() => {
      this.modeOutputTimer = null;
      if (!this.modeChangeWaiter) return;
      const settledMode = modeFromTerminalText(this.modeOutputBuffer);
      const settledFooter = cleanTerminalText(this.modeOutputBuffer);
      const settledFooterCount = (
        settledFooter.match(/for\s*agents|foragents/gi) || []
      ).length;
      const settledDefaultFooter = /for\s*shortcuts|forshortcuts/i.test(
        settledFooter,
      );
      if (
        settledMode &&
        (settledMode !== this.modeChangeWaiter.previousMode ||
          (!settledDefaultFooter && settledFooterCount < 2))
      ) {
        return;
      }
      this.observeMode("default");
    }, this.modeOutputSettleMs);
    return [];
  }

  async setMode(payload, executor) {
    const requested = normalizeClaudeMode(payload?.mode);
    const requestId = payload?.requestId || payload?.commandId || "";
    const fail = (reason) => {
      this.pendingEvents.push(
        this.modeStatusEvent({ accepted: false, reason, requestId }),
      );
      return false;
    };
    if (this.modeControl !== "supported") return fail("mode_control_unsupported");
    if (!this.sessionReady) return fail("mode_change_not_ready");
    if (!this.availableModes().some((item) => item.id === requested)) {
      return fail("mode_not_available");
    }
    if (!executor || typeof executor.write !== "function") {
      return fail("mode_control_unavailable");
    }
    if (this.taskActive || this.pendingInteractionInputs.size > 0) {
      return fail("mode_change_busy");
    }
    if (this.disposed || this.nativeControlActive || this.modeChangeWaiter) return fail("mode_change_in_progress");
    if (requested === this.currentMode) {
      this.pendingEvents.push(
        this.modeStatusEvent({ accepted: true, requestId }),
      );
      return true;
    }

    this.nativeControlActive = true;
    const epoch = this.nativeControlEpoch || 0;
    try {
      const visited = new Set([this.currentMode]);
      for (let step = 0; step < this.modeChangeMaxSteps; step += 1) {
        const previousMode = this.currentMode;
        const observedMode = this.waitForModeChange(previousMode);
        executor.write(CLAUDE_SHIFT_TAB);
        const nextMode = await observedMode;
        if (this.disposed || epoch !== (this.nativeControlEpoch || 0)) return fail('mode_change_interrupted');
        if (!nextMode) return fail("mode_change_not_confirmed");
        if (nextMode === requested) {
          this.pendingEvents.push(
            this.modeStatusEvent({ accepted: true, requestId }),
          );
          return true;
        }
        if (visited.has(nextMode)) return fail("mode_not_reachable");
        visited.add(nextMode);
      }
      return fail("mode_not_reachable");
    } finally { this.nativeControlActive = false; }
  }

  resizeScreen(cols, rows) { this.screen?.resize(cols, rows); }

  hasRestoredDraft() {
    if (!this.checkInterruptedDraft || !this.screen) return false;
    const buffer = this.screen.terminal.buffer.active;
    let row = buffer.baseY + buffer.cursorY;
    let line = buffer.getLine(row);
    while (line?.isWrapped && row > 0) line = buffer.getLine(--row);
    const text = line?.translateToString(true) || "";
    const prompt = text.match(/^\s*❯[ \u00a0]?/);
    if (!prompt) return false;
    const draft = text.slice(prompt[0].length).trim();
    // At column two an empty editor can paint a dim suggestion. The old
    // prompt itself, or a cursor inside actual input, is evidence of a draft.
    return Boolean(draft && (this.previousPrompt?.startsWith(draft) ||
      buffer.baseY + buffer.cursorY > row || buffer.cursorX > prompt[0].length));
  }

  async submitRemoteMessage(executor, message, { onRefusal, stagedAttachments = [], origin, isCommand } = {}) {
    if (this.checkInterruptedDraft) {
      await this.screen?.flush;
      if (this.hasRestoredDraft()) {
        onRefusal?.("native_local_draft");
        return false;
      }
    }
    if (this.disposed || this.nativeControlActive) return false;
    if (stagedAttachments.length) message = buildPtyPromptText(message, stagedAttachments);
    if (origin === "supervisor" || isCommand) {
      this.nonUserRailPrompt = { text: message.trim(), until: Date.now() + 30_000 };
    }
    if (typeof executor?.submitMessage === 'function') return (await executor.submitMessage(message)) !== false;
    executor.write(message);
    await delay(30);
    if (this.disposed || this.nativeControlActive) return false;
    executor.write('\r'); return true;
  }

  handleTerminalInput(data, executor) {
    if (!this.nativeControlActive) { this.terminalResponses = null; return false; }
    if (data.includes('\x03')) { this.onInterrupt(); executor.interrupt(); return true; }
    const replies = (this.terminalResponses ||= new TerminalResponseFilter()).push(data);
    if (replies) executor.write(replies);
    return true;
  }

  onInterrupt() {
    this.nativeControlEpoch = (this.nativeControlEpoch || 0) + 1;
    if (this.modeOutputTimer) { clearTimeout(this.modeOutputTimer); this.modeOutputTimer = null; }
    for (const name of ['modeChangeWaiter', 'effortWaiter']) {
      const waiter = this[name];
      if (waiter) { clearTimeout(waiter.timer); this[name] = null; waiter.resolve(null); }
    }
  }

  // The levels this session's terminal can put on a running turn.
  //
  // The list is the slider's list. A level the runtime cannot take is a row
  // that fails when it is tapped, so the App is handed exactly the levels
  // the runtime has.
  availableEfforts() {
    if (this.effortControl !== "supported") return [];
    return this.effortLevels.filter((level) => !this.modelEffortLevels || this.modelEffortLevels.includes(level));
  }

  effortStatusEvent({ accepted, reason, requestId } = {}) {
    const levels = this.availableEfforts();
    return {
      type: "agent.effort.status",
      provider: "claude",
      runtime: "claude-pty",
      sessionId: this.sessionId,
      effort: !this.modelEffortLevels || levels.includes(this.currentEffort) ? this.currentEffort : null,
      effortControl: levels.length ? "supported" : "unsupported",
      availableEfforts: levels,
      ...(accepted == null ? {} : { accepted: Boolean(accepted) }),
      ...(reason ? { reason: safeText(reason, 128) } : {}),
      ...(requestId ? { requestId: safeText(requestId, 96) } : {}),
    };
  }

  async reconcileEffortWithModel({ model, provider, config, executor }) {
    this.modelEffortLevels = readerEffortLevels(config, model, provider);
    const supported = this.availableEfforts();
    if (this.currentEffort && supported.length && !supported.includes(this.currentEffort)) {
      const settings = { reasoning_effort: this.currentEffort };
      clampReasoningEffortInBody(settings, model, () => supported);
      await this.setEffort({ effort: settings.reasoning_effort }, executor);
    }
    this.pendingEvents.push(this.effortStatusEvent());
    this.onEventsReady?.();
  }

  // Reads the session's level out of the terminal.
  //
  // Two things are read from the repaints: the badge in the status line,
  // which says which level the session is on, and the line the TUI prints
  // after it applied one, which says which level it applied.
  observeEffortInOutput(data) {
    this.effortOutputBuffer = `${this.effortOutputBuffer}${data}`.slice(-12_000);
    const squashed = squashTerminalText(this.effortOutputBuffer);
    const waiter = this.effortWaiter;
    if (waiter) {
      const hit = waiter.matches(squashed);
      if (hit) {
        clearTimeout(waiter.timer);
        this.effortWaiter = null;
        waiter.resolve(hit);
      }
    }
    const badge = effortBadgeFromTerminalText(squashed);
    if (badge) {
      const firstBadge = this.effortControl !== "supported";
      this.effortControl = "supported";
      if (badge !== this.currentEffort) {
        this.currentEffort = badge;
        this.pendingEvents.push(this.effortStatusEvent());
      } else if (firstBadge) {
        // The badge appeared for the first time: the session can be told
        // what it can do, even though the level itself did not change.
        this.pendingEvents.push(this.effortStatusEvent());
      }
    }
    const applied = effortLandedFromTerminalText(squashed);
    if (applied && applied !== this.currentEffort) {
      this.currentEffort = applied;
      this.pendingEvents.push(this.effortStatusEvent());
    }
  }

  waitForEffortText(matches, timeoutMs = DEFAULT_EFFORT_CHANGE_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.effortWaiter?.resolve === resolve) this.effortWaiter = null;
        resolve(null);
      }, timeoutMs);
      this.effortWaiter = { matches, resolve, timer };
    });
  }

  // Puts a level on a running session.
  //
  // The terminal's own slider is the only place a running session's level
  // can be changed, so the command is typed the way the reader would type
  // it and the terminal's own answer is what says it worked.
  async setEffort(payload, executor) {
    const requested = String(payload?.effort || "").trim().toLowerCase();
    const requestId = payload?.requestId || payload?.commandId || "";
    const fail = (reason) => {
      this.pendingEvents.push(
        this.effortStatusEvent({ accepted: false, reason, requestId }),
      );
      return false;
    };
    if (this.effortControl !== "supported") return fail("effort_control_unsupported");
    if (!this.sessionReady) return fail("effort_change_not_ready");
    if (!this.availableEfforts().includes(requested)) {
      return fail("effort_level_unsupported");
    }
    if (!executor || typeof executor.write !== "function") {
      return fail("effort_control_unavailable");
    }
    if (this.taskActive || this.pendingInteractionInputs.size > 0) {
      return fail("effort_change_busy");
    }
    if (this.disposed || this.nativeControlActive || this.effortWaiter) return fail("effort_change_in_progress");
    if (requested === this.currentEffort) {
      this.pendingEvents.push(
        this.effortStatusEvent({ accepted: true, requestId }),
      );
      return true;
    }

    this.nativeControlActive = true;
    const epoch = this.nativeControlEpoch || 0;
    const active = () => !this.disposed && epoch === (this.nativeControlEpoch || 0);
    try {
      // Open the slider. Old confirmation lines are not evidence of this menu.
      this.effortOutputBuffer = '';
      const slider = this.waitForEffortText(effortSliderFromTerminalText);
      executor.write("/effort\r");
      if (!(await slider)) return fail("effort_change_not_confirmed");
      if (!active()) return fail('effort_change_interrupted');

      // The slider's own levels are the ones this model takes: a model that
      // cannot take a level does not have it in its slider. They are read
      // from the line the slider drew, and the published list is narrowed to
      // them, so the App stops offering a row that cannot be applied.
      const sliderLevels = effortLevelsFromTerminalText(this.effortOutputBuffer);
      if (sliderLevels.length > 1) {
        this.effortLevels = sliderLevels;
        this.pendingEvents.push(this.effortStatusEvent());
      }
      const wanted = this.effortLevels.indexOf(requested);
      if (wanted < 0) return fail("effort_level_unsupported");

      // The slider opens on the level the session is already on. Walking it
      // to the far left first makes the walk to the wanted level a fixed
      // number of steps, whatever the session started on.
      executor.write(CLAUDE_EFFORT_LEFT.repeat(this.effortLevels.length));
      await delay(EFFORT_KEY_SETTLE_MS);
      if (!active()) return fail('effort_change_interrupted');
      executor.write(CLAUDE_EFFORT_RIGHT.repeat(wanted));
      await delay(EFFORT_KEY_SETTLE_MS);
      if (!active()) return fail('effort_change_interrupted');

      // `s` applies the level to this session only. `Enter` would apply it
      // as the default for new sessions as well, which writes the reader's
      // own settings file — not this session's business.
      this.effortOutputBuffer = "";
      const applied = this.waitForEffortText(effortLandedFromTerminalText);
      executor.write("s");
      const level = await applied;
      if (!active()) return fail('effort_change_interrupted');
      if (!level || level !== requested) return fail("effort_change_not_confirmed");
      this.currentEffort = level;
      this.pendingEvents.push(
        this.effortStatusEvent({ accepted: true, requestId }),
      );
      return true;
    } finally { this.nativeControlActive = false; }
  }

  questionPayload(input) {
    return {
      questions: (Array.isArray(input?.questions) ? input.questions : []).slice(0, 4).map((question, index) => ({
        id: `q${index + 1}`,
        header: String(question?.header || `Question ${index + 1}`).slice(0, 64),
        question: String(question?.question || "").slice(0, 2048),
        multiple: Boolean(question?.multiSelect),
        allow_other: true,
        options: (Array.isArray(question?.options) ? question.options : []).slice(0, 8).map((option, optionIndex) => ({
          id: `o${optionIndex + 1}`,
          label: String(option?.label || "").slice(0, 128),
          description: String(option?.description || "").slice(0, 512),
          preview: String(option?.preview || "").slice(0, 4096),
        })),
      })),
    };
  }

  questionUpdatedInput(input, response) {
    const answers = response?.answers && typeof response.answers === "object"
      ? response.answers
      : {};
    const mapped = {};
    (Array.isArray(input?.questions) ? input.questions : []).slice(0, 4).forEach((question, index) => {
      const raw = answers[`q${index + 1}`];
      const values = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
      mapped[String(question?.question || `Question ${index + 1}`)] = values.map(String).join(", ");
    });
    return { ...input, answers: mapped };
  }

  describe() {
    return {
      ...super.describe(),
      adapter: this.kind,
      runtime: "claude-pty",
      projectPath: this.projectPath,
      structuredSources: ["claude-jsonl", "claude-hook"],
    };
  }

  // Called by the session after the route resolves, before beforeStart().
  // Passing null (or nothing) leaves the settings file hooks-only, which is
  // what --native-config and an inherited route both want.
  setSettingsOverride(override) {
    this.settingsOverride = override || null;
  }

  setClaudeContextEnv(env) {
    this.claudeContextEnv = env && typeof env === "object" ? { ...env } : null;
  }

  setInjections({ instructions = "", deviceMcpConfig = null }) {
    const optionArgs = this.args.slice(0, this.args.includes("--") ? this.args.indexOf("--") : this.args.length);
    const has = (flag) => optionArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
    this.appendedInstructions = has("--system-prompt") ? "" : instructions;
    this.deviceMcpConfig = has("--strict-mcp-config") ? null : deviceMcpConfig;
  }

  get supportsDeviceTools() { return Boolean(this.mcpConfigPath); }

  buildLaunch() {
    const args = [...this.args];
    const flags = [];
    if (this.turnPlugin) flags.push("--plugin-dir", this.turnPlugin);
    if (this.hookSettingsPath) {
      // Always last: Claude Code's flagSettings layer is what makes the
      // transport override outrank ~/.claude/settings.json, and the user
      // never types this flag.
      flags.push("--settings", this.hookSettingsPath);
    }
    if (this.mcpConfigPath) flags.push("--mcp-config", this.mcpConfigPath);
    const separator = args.includes("--") ? args.indexOf("--") : args.length;
    if (this.appendedInstructions) {
      const flag = "--append-system-prompt";
      const index = args.slice(0, separator).findLastIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
      if (index < 0) flags.push(flag, this.appendedInstructions);
      else if (args[index] === flag && index + 1 < separator) {
        args[index + 1] += `\n\n${this.appendedInstructions}`;
      } else if (args[index].startsWith(`${flag}=`)) {
        args[index] += `\n\n${this.appendedInstructions}`;
      }
    }
    args.splice(separator, 0, ...flags);
    return {
      command: "claude",
      args,
      env: this.turnPlugin ? { ORIGINROUTER_CLAUDE_TURN_PORT: String(this.hookServer.port) } : {},
    };
  }

  // Keep the native mode metadata separate from hook registration. Current
  // Claude Code releases also emit and suspend PermissionRequest hooks in
  // `--print`/headless runs (the terminal prompt can therefore be mirrored
  // to OriginRouter). Older releases simply never call the hook, which is
  // harmless; omitting it here would make those current prompts invisible.
  isNonInteractive(args) {
    return args.includes("-p") || args.includes("--print");
  }

  async beforeStart({ sessionId, send, onEventsReady, onInteractionRequest, onPreToolUse, attachmentContext }) {
    if (this.deviceMcpConfig) {
      const directory = join(getStateDir(), "tmp", "claude-mcp");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.mcpConfigPath = join(directory, `session-mcp-${process.pid}.json`);
      const { command, args, env } = this.deviceMcpConfig;
      writeFileSync(this.mcpConfigPath, JSON.stringify({ mcpServers: {
        originrouter_device: { command, args, env },
      } }), { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(this.mcpConfigPath, 0o600);
    }
    this.attachmentContext = attachmentContext;
    this.scanner.attachmentContext = attachmentContext;
    this.onEventsReady = onEventsReady;
    const dispatchInteraction = (interaction, callId, attemptId) => {
      const request = attemptId == null ? interaction : { ...interaction, callId, attemptId };
      if (typeof onInteractionRequest === "function") {
        onInteractionRequest(request);
      } else {
        this.pendingEvents.push(request);
      }
      this.onEventsReady?.();
    };
    this.sessionId = sessionId ?? null;
    const useTurnPlugin = onEventsReady && !this.isNonInteractive(this.args);
    const hasBuiltInToolHooks = Boolean(this.rewindObserver || this.repoRadar);
    const composedPreToolUse = (typeof onPreToolUse === "function" || hasBuiltInToolHooks)
      ? async (payload) => {
          const toolName = String(payload?.tool_name || payload?.toolName || "");
          const toolInput = payload?.tool_input || payload?.toolInput || {};
          const filePath = toolInput?.file_path || toolInput?.path || toolInput?.notebook_path || "";
          const isWriteTool = /^(Write|Edit|MultiEdit|NotebookEdit)$/i.test(toolName);
          if (isWriteTool && filePath && this.repoRadar) {
            const collision = await this.repoRadar.evaluateWriteCollision({
              workspaceDir: this.cwd,
              targetPath: filePath,
            });
            if (collision?.decision === "deny") {
              return { decision: "deny", reason: collision.reason };
            }
          }
          if (this.rewindObserver && typeof this.rewindObserver.onPreToolUse === "function") {
            try {
              this.rewindObserver.onPreToolUse({
                ...payload,
                session_id: payload?.session_id || this.sessionId || this.nativeSessionId || "default",
                turn_id: payload?.turn_id || this.nativeTurnId || this.promptId || "turn_active",
                cwd: payload?.cwd || this.cwd,
              });
            } catch {
              // never block user workflow on backup store failure
            }
          }
          if (typeof onPreToolUse === "function") {
            return await Promise.resolve(onPreToolUse(payload));
          }
          return true;
        }
      : undefined;
    const version = useTurnPlugin || composedPreToolUse ? await runCapture("claude", ["--version"]) : null;
    const revision = version?.ok ? version.output?.split(/\s+/)[0] : null;
    const registerHttpPreToolUse = typeof composedPreToolUse === "function" && Boolean(revision) &&
      [0, 1].includes(compareSemver(revision, CLAUDE_HTTP_PRE_TOOL_USE_VERSION));
    this.startedAt = Date.now();
    this.scanner = new ClaudeJsonlScanner({ transcriptPath: null, startedAt: this.startedAt });
    this.scanner.attachmentContext = attachmentContext;
    this.hookServer = await this.hookServerFactory({
      onPreToolUse: registerHttpPreToolUse ? composedPreToolUse : undefined,
      // How long the hook server may hold a permission open before answering
      // Claude Code with a timeout. Derived from the same config value that
      // stamps the interaction's own deadline, plus the grace in between, so
      // the request's window always closes first and this only catches an
      // answer that never arrives. `0` disables it entirely.
      permissionTimeoutMs: agentInteractionGraceMs(
        agentInteractionTimeoutMsFromConfig(readConfig()),
      ),
      onSessionStart: (sessionId, payload) => {
        this.sessionReady = true;
        this.nativeSessionId = sessionId;
        this.rewindTurnBaselineLoaded = false;
        this.rewindBaselineTranscriptPath = typeof payload?.transcript_path === "string" && payload.transcript_path
          ? payload.transcript_path
          : this.nativeSessionId
            ? join(getClaudeProjectPath(this.cwd), `${sessionId}.jsonl`)
            : "";
        this.checkInterruptedDraft = false;
        this.turnStartedMs = null;
        this.promptId = null;
        this.nativeTurnId = null;
        this.taskActive = false;
        this.nativeSessionState = null;
        this.authoritativeTurnState = "idle";
        this.activeBackgroundTasks = 0;
        this.runningSubagents.clear();
        this.lastIdleAt = 0;
        const transcriptPath = payload.transcript_path || null;
        if (transcriptPath) {
          this.scanner.setTranscriptPath(transcriptPath, this.startedAt);
        }
        const source = typeof payload.source === "string" && payload.source.trim()
          ? payload.source.trim().slice(0, 32)
          : null;
        this.pendingEvents.push({
          type: "agent.session.start",
          provider: "claude",
          sessionId,
          cwd: payload.cwd,
          transcriptPath,
          ...(source ? { source } : {}),
        });
        this.observeMode(payload.permission_mode || payload.permissionMode);
        this.onEventsReady?.();
      },
      onPermissionRequest: (callId, event, meta = {}) => {
        const interactionId = claudeHookInteractionId(callId, meta.attemptId);
        this.observeMode(event.permissionMode);
        // Stage 8.9: dual-emit. Legacy event first (the relay and
        // downstream consumers expect it); then the new
        // agent.interaction.requested envelope for the App card
        // model. The hook server itself never sees sessionId; the
        // adapter enriches from this.sessionId captured above.
        this.pendingEvents.push({ ...event, callId: interactionId });
        this.pendingInteractionInputs.set(interactionId, {
          callId,
          kind: "permission",
          tool: event.tool,
          input: event.input && typeof event.input === "object" ? event.input : {},
          permissionSuggestions: Array.isArray(event.permissionSuggestions)
            ? event.permissionSuggestions
            : [],
          identity: meta.identity || null,
          toolDigest: meta.toolDigest || null,
          promptId: meta.promptId || this.promptId || null,
          attemptId: meta.attemptId,
        });
        if (meta.identity) this.pendingInteractionIdsByIdentity.set(meta.identity, interactionId);
        if (this.sessionId == null) return;
        try {
          const interaction = event.tool === "AskUserQuestion"
            ? buildInteractionRequest({
                provider: "claude",
                runtime: "claude-pty",
                sessionId: this.sessionId,
                interactionId,
                source: INTERACTION_SOURCES.HOOK,
                kind: INTERACTION_KINDS.QUESTIONS,
                title: "Claude has questions",
                prompt: "Answer the questions to continue.",
                payload: this.questionPayload(event.input),
                expiresAt: claudeInteractionExpiresAt(),
              })
            : event.tool === "ExitPlanMode" || event.tool === "exit_plan_mode"
              ? buildInteractionRequest({
                  provider: "claude",
                  runtime: "claude-pty",
                  sessionId: this.sessionId,
                  interactionId,
                  source: INTERACTION_SOURCES.HOOK,
                  kind: INTERACTION_KINDS.CONFIRM,
                  title: "Implement this plan?",
                  prompt: "Review Claude's plan before continuing.",
                  payload: {
                    tool: event.tool,
                    display_name: "Exit plan mode",
                    plan: typeof event.input?.plan === "string" ? event.input.plan.slice(0, 65_536) : "",
                  },
                  expiresAt: claudeInteractionExpiresAt(),
                })
              : permissionEventToInteraction({ ...event, callId: interactionId }, {
                  source: INTERACTION_SOURCES.HOOK,
                  runtime: "claude-pty",
                  sessionId: this.sessionId,
                  createdAt: Date.now(),
                  expiresAt: claudeInteractionExpiresAt(),
                });
          dispatchInteraction(interaction, callId, meta.attemptId);
        } catch (err) {
          // Defensive: the helper only throws on shape-invalid
          // input. Don't crash the session; legacy event is
          // already on the queue.
          console.error(`[claudeAdapter] dual-emit failed: ${err.message}`);
        }
      },
      onPermissionTimeout: (callId, event, meta = {}) => {
        const interactionId = claudeHookInteractionId(callId, meta.attemptId);
        this.forgetPendingInteraction(interactionId);
        // The hook server's hold ended without a remote decision — either its
        // timer fired or every client waiting for the answer hung up. Tell the
        // front end explicitly so it can show why rather than waiting for an
        // agent.permission.resolved that will never come.
        this.pendingEvents.push({
          type: "agent.permission.resolved",
          provider: "claude",
          callId: interactionId,
          decision: "denied",
          reason: meta.reason || "timeout",
          status: meta.reason === "client_disconnected" ? "canceled" : "expired",
        });
        this.onEventsReady?.();
      },
      onElicitationRequest: (callId, event, meta = {}) => {
        const interactionId = claudeHookInteractionId(callId, meta.attemptId);
        this.pendingInteractionInputs.set(interactionId, {
          callId,
          kind: "elicitation",
          mode: event.mode,
          serverName: event.serverName || "",
          promptId: this.promptId || null,
          attemptId: meta.attemptId,
        });
        dispatchInteraction(buildInteractionRequest({
          provider: "claude",
          runtime: "claude-pty",
          sessionId: this.sessionId,
          interactionId,
          source: INTERACTION_SOURCES.HOOK,
          kind: event.mode === "url" ? INTERACTION_KINDS.URL : INTERACTION_KINDS.FORM,
          title: event.serverName || "Claude MCP request",
          prompt: event.message || "The MCP server needs input.",
          payload: event.mode === "url"
            ? { url: event.url, server_name: event.serverName }
            : { schema: event.requestedSchema, server_name: event.serverName },
          containsSecret: schemaContainsSecret(event.requestedSchema),
          expiresAt: claudeInteractionExpiresAt(),
        }), callId, meta.attemptId);
      },
      onElicitationTimeout: (callId, _event, meta = {}) => {
        const interactionId = claudeHookInteractionId(callId, meta.attemptId);
        this.forgetPendingInteraction(interactionId);
        this.pendingEvents.push({
          type: "agent.permission.resolved",
          provider: "claude",
          callId: interactionId,
          decision: "denied",
          reason: meta.reason || "timeout",
          status: ["client_disconnected", "redelivered"].includes(meta.reason) ? "canceled" : "expired",
        });
        this.onEventsReady?.();
      },
      onHookEvent: (payload) => {
        const hookEvent = safeText(
          payload.hook_event_name || payload.hookEventName,
          64,
        );
        if (
          hookEvent === "PostToolUse" ||
          hookEvent === "PostToolUseFailure" ||
          hookEvent === "PermissionDenied"
        ) {
          if (hookEvent === "PostToolUse" && this.rewindObserver?.onPostToolUse) {
            try { this.rewindObserver.onPostToolUse(payload); } catch {}
          }
          const interactionId = this.findTerminalPermission(payload);
          if (interactionId) {
            const { callId = interactionId, attemptId } = this.pendingInteractionInputs.get(interactionId);
            const accepted = hookEvent !== "PermissionDenied";
            if (this.hookServer?.releasePermissionSilently) {
              this.hookServer.releasePermissionSilently(callId, { attemptId });
            } else {
              this.hookServer?.resolvePermission({
                callId,
                ...(attemptId != null ? { attemptId } : {}),
                decision: accepted ? "approved" : "denied",
                reason: "handled_in_terminal",
              });
            }
            this.recordTerminalInteraction(interactionId, accepted);
          }
        } else if (hookEvent === "ElicitationResult") {
          const rawId = safeText(payload.elicitation_id || payload.elicitationId, 191);
          const serverName = safeText(payload.mcp_server_name || payload.serverName, 191);
          const interactionId = this.pendingInteractionInputs.get(rawId)?.kind === "elicitation"
            ? rawId
            : this.findUniquePendingInteraction((entry) => entry.kind === "elicitation" && entry.callId === rawId)
              || this.findUniquePendingInteraction((entry) =>
                entry.kind === "elicitation" && (!serverName || entry.serverName === serverName));
          if (interactionId) {
            const { callId = interactionId, attemptId } = this.pendingInteractionInputs.get(interactionId);
            this.hookServer?.releaseElicitationSilently?.(callId, { attemptId });
            this.recordTerminalInteraction(interactionId, safeText(payload.action, 32).toLowerCase() === "accept");
          }
        }
        this.observeMode(payload.permission_mode || payload.permissionMode);
        if (hookEvent === "OriginRouterSessionState") {
          this.observeNativeSessionState(payload);
          return;
        }
        if (hookEvent === "OriginRouterTurn") {
          this.observeNativeTurn(payload);
          return;
        }
        const event = mapClaudeHookEvent(payload);
        if (hookEvent === "SubagentStart") {
          const subId = safeText(payload.agent_id || payload.task_id || payload.tool_use_id, 195);
          if (subId) this.runningSubagents.add(subId);
        } else if (hookEvent === "SubagentStop") {
          const subId = safeText(payload.agent_id || payload.task_id || payload.tool_use_id, 195);
          if (subId) this.runningSubagents.delete(subId);
          if (Array.isArray(payload.background_tasks)) {
            this.activeBackgroundTasks = payload.background_tasks.filter((task) =>
              !["shell", "bash", "local_bash", "monitor"].includes(String(task?.type || "").trim().toLowerCase()),
            ).length;
          }
        }
        if (hookEvent === "UserPromptSubmit") {
          const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
          const excluded = this.nonUserRailPrompt;
          const automated = excluded?.until >= Date.now() && excluded.text === prompt;
          if (automated) this.nonUserRailPrompt = null;
          if (event && prompt && !automated && !prompt.startsWith('/')) event.userTurnStarted = true;
          const promptId = payload.prompt_id || payload.promptId || null;
          if (promptId && this.activeBackgroundTasks === 0 && this.runningSubagents.size === 0) {
            this.cancelPendingInteractions({ reason: "superseded_by_new_prompt", promptIdNotEqual: promptId });
          }
          this.previousPrompt = typeof payload.prompt === "string" ? payload.prompt : "";
          this.checkInterruptedDraft = false;
          this.nativeTurnId = null;
          this.promptId = promptId;
          this.turnStartedMs = Date.now();
          this.taskActive = true;
          this.authoritativeTurnState = "running";
          this.ensureRewindTurnBaseline();
          this.rewindTurns.beginTurn({ turnId: promptId, messageId: promptId });
        } else if (hookEvent === "Stop") {
          if (payload.prompt_id && this.promptId && payload.prompt_id !== this.promptId) return;
          if (this.nativeSessionState === "waiting") return;
          const hasExplicitBg = Array.isArray(payload.background_tasks);
          // Match Claude Code's own `session.state` definition: background agents
          // and workflows keep the session active; background shells/monitors alone
          // (such as dev servers) do not hold the turn open indefinitely.
          const bgCount = hasExplicitBg
            ? payload.background_tasks.filter((task) =>
                !["shell", "bash", "local_bash", "monitor"].includes(String(task?.type || "").trim().toLowerCase()),
              ).length
            : this.runningSubagents.size;
          this.activeBackgroundTasks = bgCount;
          if (hasExplicitBg && bgCount === 0) this.runningSubagents.clear();
          if (bgCount > 0 && this.nativeSessionState !== "idle") {
            // Claude Code paused the foreground turn while background agents or
            // workflows are still running and will wake it. Keep the turn active
            // and do not emit a premature `agent.task.complete`.
            this.taskActive = true;
            this.publishAuthoritativeTurnState("running", "claude_stop_background_tasks");
            return;
          }
          if (!this.taskActive && this.turnStartedMs) return;
          this.taskActive = false;
          this.cancelPendingInteractions({ reason: "turn_idle" });
          this.authoritativeTurnState = "idle";
          this.lastIdleAt = Date.now();
          this.rewindTurns.endTurn();
        } else if (hookEvent === "StopFailure") {
          if (payload.prompt_id && this.promptId && payload.prompt_id !== this.promptId) return;
          if (!this.taskActive && this.turnStartedMs) return;
          this.taskActive = false;
          this.activeBackgroundTasks = 0;
          this.runningSubagents.clear();
          this.cancelPendingInteractions({ reason: "turn_failed" });
          this.authoritativeTurnState = "idle";
          this.lastIdleAt = Date.now();
          this.rewindTurns.endTurn();
        } else if (hookEvent === "SessionEnd") {
          this.taskActive = false;
          this.nativeTurnId = null;
          this.activeBackgroundTasks = 0;
          this.runningSubagents.clear();
          this.cancelPendingInteractions({ reason: "session_ended" });
          this.authoritativeTurnState = "idle";
          this.lastIdleAt = Date.now();
          this.rewindTurns.endTurn();
        }
        if (event) this.pendingEvents.push(event);
        if (event?.type.startsWith("agent.task.")) this.onEventsReady?.();
      },
    });
    const attachment = attachmentContext?.();
    this.hookSettingsPath = generateClaudeHookSettings({
      attachmentDir: attachment?.store.ensureSessionDir(attachment.conversationKey),
      port: this.hookServer.port,
      registerPermissionRequest: true,
      registerElicitation: true,
      registerHttpPreToolUse,
      settingsOverride: this.settingsOverride,
      claudeContextEnv: this.claudeContextEnv,
      allowDeviceToolsMcp: this.supportsDeviceTools,
      // Same value the hook server was started with above. Read again rather
      // than held in a field so a config change between the two is not
      // possible to half-apply — both are written from one expression, and a
      // config change between them lands on the next session, not between two
      // halves of this one.
      permissionTimeoutMs: agentInteractionGraceMs(
        agentInteractionTimeoutMsFromConfig(readConfig()),
      ),
    });
    if (useTurnPlugin) {
      this.screen = new NativeTerminalScreen(null, process.stdout.columns || 100, process.stdout.rows || 30);
      if (revision && [0, 1].includes(compareSemver(revision, "2.1.287"))) {
        // The TUI generates type files inside --plugin-dir. Installed npm
        // packages may be read-only and shared by multiple concurrent runs.
        let directory;
        try {
          directory = mkdtempSync(join(dirname(this.hookSettingsPath), "turn-"));
          const sourceDir = fileURLToPath(new URL("../../assets/claude-turn", import.meta.url));
          try {
            cpSync(sourceDir, directory, { recursive: true });
          } catch {
            // Windows AV / NTFS filter drivers can fail CopyFileExW with EIO on
            // newly created temp directories. Fall back to plain read/write copy.
            const copyFallback = (src, dest) => {
              mkdirSync(dest, { recursive: true });
              for (const entry of readdirSync(src, { withFileTypes: true })) {
                const srcPath = join(src, entry.name);
                const destPath = join(dest, entry.name);
                if (entry.isDirectory()) copyFallback(srcPath, destPath);
                else if (entry.isFile()) writeFileSync(destPath, readFileSync(srcPath));
              }
            };
            copyFallback(sourceDir, directory);
          }
          const hookManifest = join(directory, "hooks", "hooks.json");
          const baseHooks = readFileSync(hookManifest, "utf8");
          const hooks = JSON.parse(baseHooks);
          hooks.modules.push("./sessionState.js");
          writeFileSync(hookManifest, JSON.stringify(hooks));
          // Older native builds expose turn hooks but reject the session-state event.
          const validation = await runCapture("claude", ["plugin", "validate", directory]);
          if (!validation.ok) writeFileSync(hookManifest, baseHooks);
          this.turnPlugin = directory;
        } catch (error) {
          try { if (directory) rmSync(directory, { recursive: true, force: true }); } catch {}
          process.stderr.write(`[originrouter] Claude turn hook unavailable (${error.code || "copy failed"}); using standard hooks.\n`);
        }
      }
    }
  }

  setChildPid(pid) {
    this.childPid = pid;
  }

  publishAuthoritativeTurnState(nextState, source, { emitTaskStart = false, nativeWaitingPrompt = false } = {}) {
    if (!["running", "idle", "waiting_approval", "waiting_input"].includes(nextState)) return;
    if (nextState === this.authoritativeTurnState) return;
    this.authoritativeTurnState = nextState;
    if (nextState === "running" && emitTaskStart) {
      this.ensureRewindTurnBaseline();
      if (!this.rewindTurns.activeTurn()) this.rewindTurns.beginTurn({});
      this.pendingEvents.push({ type: "agent.task.started", provider: "claude", source });
    } else {
      this.pendingEvents.push({
        type: "agent.turn.state", provider: "claude", state: nextState, source,
        ...(nativeWaitingPrompt ? {
          waitingFor: "permission_prompt", nativeWaitingPrompt: true,
          hasPendingInteraction: this.pendingInteractionInputs.size > 0,
        } : {}),
        ...(nextState === "idle" ? { clearInteractions: true } : {}),
      });
    }
    this.onEventsReady?.();
  }

  // Authoritative level-triggered session state from Claude Code's own
  // `session.state` hook (`busy` covers both active turns and running
  // background agents; `waiting` covers user prompts; `idle` means done).
  observeNativeSessionState({ status, waitingFor } = {}) {
    if (!this.turnPlugin) return;
    const normalized = safeText(status, 32).toLowerCase();
    if (!["busy", "waiting", "idle"].includes(normalized)) return;
    this.nativeSessionState = normalized;
    if (normalized === "busy") {
      this.taskActive = true;
      this.turnStartedMs ||= Date.now();
      this.publishAuthoritativeTurnState("running", "claude_session_state", {
        emitTaskStart: this.authoritativeTurnState === "idle",
      });
      return;
    }
    if (normalized === "waiting") {
      this.taskActive = true;
      this.turnStartedMs ||= Date.now();
      const target = safeText(waitingFor, 64).toLowerCase() === "permission prompt"
        ? "waiting_approval"
        : "waiting_input";
      this.publishAuthoritativeTurnState(target, "claude_session_state", {
        nativeWaitingPrompt: target === "waiting_approval",
      });
      return;
    }
    // `idle`: Claude Code itself confirms neither a turn nor a background agent is running.
    this.taskActive = false;
    this.nativeTurnId = null;
    this.activeBackgroundTasks = 0;
    this.runningSubagents.clear();
    this.lastIdleAt = Date.now();
    this.cancelPendingInteractions({ reason: "session_idle" });
    this.publishAuthoritativeTurnState("idle", "claude_session_state");
  }

  observeNativeTurn({ turnId, phase }) {
    if (!this.turnPlugin || typeof turnId !== "string" || !turnId) return;
    if (phase === "start") {
      // Background agent wakeups and system-triggered turns can start without a
      // preceding UserPromptSubmit; never drop `turn.start` when `!this.taskActive`.
      const wasActive = this.taskActive || this.authoritativeTurnState !== "idle";
      this.taskActive = true;
      this.turnStartedMs ||= Date.now();
      this.nativeTurnId = turnId;
      if (!wasActive) {
        this.publishAuthoritativeTurnState("running", "claude_turn_start", { emitTaskStart: true });
      }
      return;
    }
    if (!this.taskActive || turnId !== this.nativeTurnId) return;
    const type = { aborted: "agent.task.aborted", answer: "agent.task.complete",
      refusal: "agent.task.failed", error: "agent.task.failed" }[phase];
    if (typeof type !== "string") return;
    if (phase === "answer" && this.nativeSessionState === "waiting") return;
    this.nativeTurnId = null;
    if (phase === "answer" && (this.activeBackgroundTasks > 0 || this.runningSubagents.size > 0)) {
      // The foreground answer paused while background subagents/tasks are still
      // running; wait for `session.state("idle")` or a clean Stop to close the turn.
      this.publishAuthoritativeTurnState("running", "claude_turn_background_active");
      return;
    }
    this.taskActive = false;
    this.checkInterruptedDraft = phase === "aborted";
    this.cancelPendingInteractions({ reason: phase === "aborted" ? "turn_aborted" : "turn_ended" });
    this.authoritativeTurnState = "idle";
    this.lastIdleAt = Date.now();
    if (phase !== "answer") {
      this.activeBackgroundTasks = 0;
      this.runningSubagents.clear();
    }
    this.pendingEvents.push({ type, provider: "claude", id: this.promptId || turnId,
      eventId: `claude_turn_${turnId}_end`, reason: phase === "aborted" ? "user_interrupted" : phase });
    this.onEventsReady?.();
  }

  reconcileIdleTurn() {
    if (!this.childPid || !this.nativeSessionId || this.pendingInteractionInputs.size) return;
    let record;
    try {
      record = JSON.parse(readFileSync(join(claudeSessionsDir(), `${this.childPid}.json`), "utf8"));
    } catch { return; }
    if (record.pid !== this.childPid || record.sessionId !== this.nativeSessionId
        || !Number.isFinite(record.statusUpdatedAt)) return;
    if (record.status === "busy") {
      if (!this.taskActive && record.statusUpdatedAt > this.lastIdleAt) {
        this.taskActive = true;
        this.turnStartedMs = record.statusUpdatedAt;
        this.publishAuthoritativeTurnState("running", "claude_session_file");
      }
      return;
    }
    if (!this.taskActive) return;
    // If Claude's own live `session.state` hook explicitly says `busy`, do not
    // let an older or asynchronous session file snapshot force idle.
    if (this.nativeSessionState === "busy" || this.nativeSessionState === "waiting") return;
    // Allow the native completion to report the outcome first. An older
    // idle snapshot (including the initial one) cannot close a newer turn.
    if (record.status !== "idle" ||
        record.statusUpdatedAt <= this.turnStartedMs || Date.now() - record.statusUpdatedAt < 2000) return;
    this.taskActive = false;
    this.nativeTurnId = null;
    this.activeBackgroundTasks = 0;
    this.runningSubagents.clear();
    this.checkInterruptedDraft = true;
    this.authoritativeTurnState = "idle";
    this.lastIdleAt = Date.now();
    this.pendingEvents.push({ type: "agent.ready", provider: "claude" });
  }

  scanStructuredEvents() {
    const scanned = this.scanner.scan().filter(event => {
      if (event.type !== "agent.task.aborted") return true;
      if (this.turnStartedMs && (!this.taskActive || Date.parse(event.createdAt) < this.turnStartedMs)) return false;
      this.taskActive = false;
      this.checkInterruptedDraft = true;
      this.nativeTurnId = null;
      this.activeBackgroundTasks = 0;
      this.runningSubagents.clear();
      this.cancelPendingInteractions({ reason: "turn_aborted" });
      this.authoritativeTurnState = "idle";
      this.lastIdleAt = Date.now();
      return true;
    });
    const events = this.pendingEvents.splice(0);
    this.reconcileIdleTurn();
    const last = events.at(-1);
    // A tool start in a delayed transcript must not reopen a closed turn.
    if (!this.taskActive && this.turnStartedMs && scanned.some(e => e.type === "agent.tool_call.start")) {
      if (["agent.task.aborted", "agent.task.failed", "agent.task.complete"].includes(last?.type)) {
        return [...events.slice(0, -1), ...scanned, last];
      }
      if (!this.pendingEvents.length && !this.pendingInteractionInputs.size &&
          !scanned.some(e => e.type === "agent.task.aborted")) {
        this.pendingEvents.push({ type: "agent.ready", provider: "claude" });
      }
    }
    return [...events, ...scanned, ...this.pendingEvents.splice(0)];
  }

  getTranscriptPath() {
    return this.scanner.transcriptPath || null;
  }

  readConversationHistory(options = {}) {
    return readClaudeConversationHistory(this.getTranscriptPath(), { ...options, attachmentContext: this.attachmentContext?.() });
  }

  findUniquePendingInteraction(predicate) {
    const matches = [...this.pendingInteractionInputs].filter(([, entry]) => predicate(entry));
    return matches.length === 1 ? matches[0][0] : null;
  }

  findTerminalPermission(payload) {
    const nativeId = safeText(payload.tool_use_id || payload.toolUseId, 191);
    if (this.pendingInteractionInputs.has(nativeId)) return nativeId;
    const nativeMatch = nativeId && this.findUniquePendingInteraction((entry) =>
      entry.kind === "permission" && entry.callId === nativeId);
    if (nativeMatch) return nativeMatch;
    const exactId = this.pendingInteractionIdsByIdentity.get(permissionRequestIdentity(payload));
    if (exactId) return exactId;
    const tool = safeText(payload.tool_name || payload.toolName, 191);
    if (!["AskUserQuestion", "ExitPlanMode", "exit_plan_mode"].includes(tool)) return null;

    const toolDigest = permissionRequestToolDigest(payload);
    const digestId = toolDigest && this.findUniquePendingInteraction((entry) =>
      entry.kind === "permission" && entry.toolDigest === toolDigest);
    return digestId || this.findUniquePendingInteraction((entry) =>
      entry.kind === "permission" && entry.tool === tool);
  }

  recordTerminalInteraction(interactionId, accepted) {
    this.forgetPendingInteraction(interactionId);
    this.pendingEvents.push({
      type: "agent.permission.resolved",
      provider: "claude",
      callId: interactionId,
      decision: accepted ? "approved" : "denied",
      status: accepted ? "applied" : "canceled",
      reason: "handled_in_terminal",
      decisionSource: "terminal",
    });
    this.onEventsReady?.();
  }

  cancelPendingInteractions({ reason = "turn_ended", promptIdNotEqual = null } = {}) {
    const matchesPrompt = (promptId) => !promptIdNotEqual || (promptId && promptId !== promptIdNotEqual);
    const released = this.hookServer?.cancelAllSilently?.({
      reason,
      predicate: ({ callId, entry }) => matchesPrompt(
        this.pendingInteractionInputs.get(claudeHookInteractionId(callId, entry.attemptId))?.promptId || entry.promptId,
      ),
    }) || [];
    const releasedIds = new Set(released.map(({ callId, attemptId }) => claudeHookInteractionId(callId, attemptId)));
    let canceled = false;
    for (const [interactionId, entry] of this.pendingInteractionInputs) {
      if (!releasedIds.has(interactionId)) {
        if (!matchesPrompt(entry.promptId)) continue;
        const callId = entry.callId || interactionId;
        const release = { attemptId: entry.attemptId, reason };
        if (entry.kind === "elicitation") this.hookServer?.releaseElicitationSilently?.(callId, release);
        else this.hookServer?.releasePermissionSilently?.(callId, release);
      }
      this.forgetPendingInteraction(interactionId);
      this.pendingEvents.push({
        type: "agent.permission.resolved", provider: "claude", callId: interactionId,
        decision: "denied", status: "canceled", reason,
      });
      canceled = true;
    }
    if (canceled) this.onEventsReady?.();
  }

  // Both pending indexes have to move together, or a resolved call id would
  // leave a dangling identity that a later `PostToolUse` could resolve again.
  forgetPendingInteraction(interactionId) {
    const pending = this.pendingInteractionInputs.get(interactionId);
    if (pending?.identity && this.pendingInteractionIdsByIdentity.get(pending.identity) === interactionId) {
      this.pendingInteractionIdsByIdentity.delete(pending.identity);
    }
    this.pendingInteractionInputs.delete(interactionId);
  }

  resolvePermission(payload) {
    if (!this.hookServer) return false;
    const id = payload.interactionId || payload.callId || payload.id;
    if (!id) {
      this.pendingEvents.push({
        type: "agent.permission.resolve.error",
        provider: "claude",
        message: "No callId in /client/permission payload.",
      });
      return false;
    }
    const decision = payload.decision || "denied";
    const interactionId = this.pendingInteractionInputs.has(id) ? id
      : !payload.interactionId && this.findUniquePendingInteraction((entry) => entry.callId === id) || id;
    const pending = this.pendingInteractionInputs.get(interactionId);
    if (payload.attemptId != null && pending?.attemptId !== payload.attemptId) return false;
    const callId = pending?.callId || id;
    const attempt = pending?.attemptId != null ? { attemptId: pending.attemptId } : {};
    if (pending?.kind === "elicitation") {
      const action = payload.action === "submit" || payload.action === "allow"
        ? "accept"
        : payload.action === "cancel" || decision === "abort"
          ? "cancel"
          : "decline";
      const ok = this.hookServer.resolveElicitation({
        interactionId: callId,
        ...attempt,
        action,
        content: payload.response?.values || payload.response || {},
      });
      if (!ok) return false;
      this.forgetPendingInteraction(interactionId);
      this.pendingEvents.push({
        type: "agent.permission.resolved",
        provider: "claude",
        callId: interactionId,
        origin: "adapter_reply",
        decision: action === "accept" ? "approved" : action === "cancel" ? "abort" : "denied",
        decisionSource: payload.decisionSource || undefined,
      });
      return true;
    }
    const updatedInput = pending?.tool === "AskUserQuestion"
      ? this.questionUpdatedInput(pending.input, payload.response)
      : undefined;
    const ok = this.hookServer.resolvePermission({
      callId,
      ...attempt,
      decision,
      reason: payload.reason,
      updatedInput,
    });
    if (!ok) {
      this.pendingEvents.push({
        type: "agent.permission.resolve.error",
        provider: "claude",
        callId: interactionId,
        message: "No pending Claude hook permission for this callId.",
      });
      return false;
    }
    this.forgetPendingInteraction(interactionId);
    this.pendingEvents.push({
      type: "agent.permission.resolved",
      provider: "claude",
      callId: interactionId,
      origin: "adapter_reply",
      decision,
      decisionSource: payload.decisionSource || undefined,
      // Claude only supplies session-rule suggestions for some prompts.
      // Mark the fallback so the App does not claim a rule was installed.
      sessionRulePending: decision === "approved_for_session"
        && !(pending?.permissionSuggestions?.length > 0),
    });
    return true;
  }

  cleanup() {
    this.disposed = true;
    this.screen?.dispose();
    try { if (this.turnPlugin) rmSync(this.turnPlugin, { recursive: true, force: true }); } catch {}
    this.sessionReady = false;
    this.nativeControlEpoch = (this.nativeControlEpoch || 0) + 1;
    if (this.modeOutputTimer) {
      clearTimeout(this.modeOutputTimer);
      this.modeOutputTimer = null;
    }
    if (this.modeChangeWaiter) {
      clearTimeout(this.modeChangeWaiter.timer);
      this.modeChangeWaiter.resolve(null);
      this.modeChangeWaiter = null;
    }
    if (this.effortWaiter) {
      clearTimeout(this.effortWaiter.timer);
      this.effortWaiter.resolve(null);
      this.effortWaiter = null;
    }
    this.hookServer?.cancelAllSilently?.();
    this.hookServer?.stop();
    cleanupClaudeHookSettings(this.hookSettingsPath);
    cleanupClaudeHookSettings(this.mcpConfigPath);
    this.mcpConfigPath = null;
    this.pendingInteractionInputs.clear();
    this.pendingInteractionIdsByIdentity.clear();
  }
}
