import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runCapture } from "../../utils/detect.js";
import { spawnCommand } from "../../utils/spawn.js";
import { inheritSystemProxyEnv } from "../../utils/systemProxy.js";
import { mapDecisionToWire as mapDecisionToWireImpl } from "./decisionMapping.js";

// Stage 8.0A: gate Codex app-server support on semver, matching happy's
// reference at packages/happy-cli/src/codex/codexAppServerClient.ts:66-78
// (`major > 0 || minor >= 100`). Pre-0.100 Codex CLIs can print
// `app-server` in `--help` but the v2 protocol methods are not implemented
// — fail closed.
const CODEX_MIN_MINOR = 100;

// Ordinary RPCs remain short, while approvals allow enough time for a mobile
// notification, app resume, WebSocket reconnect, and a deliberate user choice.
//
// Both approval constants are fallbacks now. The real values come from
// `agent.interactionTimeoutMs` (see config/agentInteractionTimeout.js) and are
// passed in by the session. `CODEX_APPROVAL_TIMEOUT_MS` is the RPC-level
// backstop: it must outlive the decision window so the window is what the user
// configured, not this timer. `0` disables it — see withApprovalTimeout.
const CODEX_RPC_TIMEOUT_MS = 30_000;
export const REMOTE_INTERACTION_DECISION_TIMEOUT_MS = 300_000;
export const CODEX_APPROVAL_TIMEOUT_MS = 315_000;
export const CODEX_SERVER_REQUEST_CLOSED = Symbol("codex_server_request_closed");
const CODEX_ROLLOUT_RUST_LOG = "codex_core::rollout::list=off";

// Stage 8.4: SIGTERM → SIGKILL escalation window. After this many
// milliseconds the client sends SIGKILL if the child has not exited.
// The exit handler clears the timer when the real exit arrives.
const CODEX_FORCE_KILL_MS = 2_000;

// FIFO cap for the completedTurnIds dedup set. Long-running daemons stay
// within ~1000 unique turn ids without unbounded memory growth.
const COMPLETED_TURN_CAP = 1000;

// Exported for direct unit testing in tests/codexSemver.test.js.
export function parseCodexSemver(output) {
  const m = (output || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}

function meetsCodexAppServerGate(semver) {
  if (!semver) return false;
  if (semver.major > 0) return true;
  return semver.minor >= CODEX_MIN_MINOR;
}

// Per-process suffix for the provider id we define through `-c`.
//
// Why the id must be unpredictable: Codex merges its config layers by key, and
// a table merges field by field rather than replacing wholesale. Our `-c`
// overrides land in the SessionFlags layer (precedence 30) and so beat a user
// `config.toml` (20) for every field we set — but any field we do NOT set under
// the same provider id survives from the lower layer. Measured against Codex
// 0.156.1: with a fixed id, a `[model_providers.<id>]` block in the user's
// config.toml smuggled `env_http_headers`, `http_headers` and `query_params`
// onto the very request our own credential authorized, so the user's key left
// the machine to whatever endpoint we routed to.
//
// An empty-table override (`-c model_providers.<id>.http_headers={}`) does not
// clear them: the merge walks the overlay's keys, so an empty overlay table
// contributes nothing and the lower layer's entries stand. Choosing an id the
// user cannot have written is what actually removes the merge partner, and it
// costs nothing because the id is an internal handle Codex only resolves
// against `model_provider`.
const PROVIDER_ID_NONCE = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const ORIGINROUTER_NONCED_PROVIDER_RE = /^originrouter_proxy_[a-z0-9]+$/;

export function isOriginrouterCodexProviderId(providerId) {
  return ORIGINROUTER_NONCED_PROVIDER_RE.test(String(providerId || "").trim());
}

export function codexConfigDefinesModelProvider(providerId, { codexHome = null, cwd = null } = {}) {
  const id = String(providerId || "").trim();
  if (!id) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`^\\s*\\[\\s*model_providers\\s*\\.\\s*(?:"${escaped}"|'${escaped}'|${escaped})(?:\\s*\\.|\\s*\\])`, "m"),
    new RegExp(`^\\s*model_providers\\s*\\.\\s*(?:"${escaped}"|'${escaped}'|${escaped})\\s*(?:\\.|=)`, "m"),
  ];
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), ".codex");
  const candidates = [join(home, "config.toml")];
  if (cwd) candidates.push(join(cwd, ".codex", "config.toml"));
  for (const configPath of candidates) {
    if (!existsSync(configPath)) continue;
    try {
      const content = readFileSync(configPath, "utf8");
      if (patterns.some((pattern) => pattern.test(content))) return true;
    } catch {}
  }
  return false;
}

export function codexModelProviderId(rawId) {
  const base = String(rawId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${base}_${PROVIDER_ID_NONCE}`;
}

export function buildCodexModelProviderConfigArgs(modelProvider) {
  if (!modelProvider?.id || !modelProvider?.baseUrl) return [];
  let id;
  if (modelProvider.exactId) {
    const exact = String(modelProvider.exactId).trim();
    if (!isOriginrouterCodexProviderId(exact)) {
      throw new Error(`Refusing to reuse non-OriginRouter Codex model provider id: ${exact}`);
    }
    if (codexConfigDefinesModelProvider(exact, {
      codexHome: modelProvider.codexHome,
      cwd: modelProvider.cwd,
    })) {
      throw new Error(
        `Refusing to reuse Codex model provider id '${exact}' because it is defined in Codex config.toml.`,
      );
    }
    id = exact;
  } else {
    id = codexModelProviderId(modelProvider.id);
  }
  const config = [
    ["model_provider", id],
    [`model_providers.${id}.name`, modelProvider.name || "OriginRouter Proxy"],
    [`model_providers.${id}.base_url`, modelProvider.baseUrl],
    ...(modelProvider.modelCatalogUrl ? [[`model_providers.${id}.model_catalog_url`, modelProvider.modelCatalogUrl]] : []),
    [`model_providers.${id}.env_key`, modelProvider.envKey || "OPENAI_API_KEY"],
    [`model_providers.${id}.wire_api`, modelProvider.wireApi || "responses"],
  ];
  const args = config.flatMap(([key, value]) => [
    "-c",
    `${key}=${JSON.stringify(String(value))}`,
  ]);
  if (Number.isInteger(modelProvider.contextWindow) && modelProvider.contextWindow > 0) {
    args.push("-c", `model_context_window=${modelProvider.contextWindow}`);
  }
  return args;
}

export async function isCodexAppServerAvailable(options) {
  const version = await runCapture("codex", ["--version"], options);
  if (!version.ok) return false;

  const semver = parseCodexSemver(version.output);
  if (!meetsCodexAppServerGate(semver)) return false;

  const help = await runCapture("codex", ["app-server", "--help"], options);
  return help.ok || /app-server/i.test(help.output);
}

export class CodexAppServerClient {
  constructor(options = {}) {
    this.child = null;
    this.readline = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandler = null;
    this.approvalHandler = null;
    this.serverRequestHandler = null;
    // Stage 8.1: lifecycle dedup + protocol lock + timeout configuration.
    this.notificationProtocol = "unknown"; // "unknown" | "legacy" | "raw"
    this.completedTurnIds = new Set();
    this.completedTurnOrder = [];
    this.currentTurnId = null;
    this.turnOpen = false;
    // Threads run turns concurrently (a side conversation forks its own
    // thread and turns there while the main thread works). Turn state is
    // per-thread: `openTurns` maps threadId → turnId, `turnThreads` maps
    // turnId → threadId for notifications that name only the turn.
    this.openTurns = new Map();
    this.turnThreads = new Map();
    this.interruptingTurns = new Set();
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? CODEX_RPC_TIMEOUT_MS;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? CODEX_APPROVAL_TIMEOUT_MS;
    this._approvalTimers = new Map();
    // Stage 8.4: processEpoch guards every async callback so messages
    // from a previous child process cannot reach the new one. It is
    // incremented ONLY at the top of connect(). disconnect() must not
    // touch it — otherwise the in-flight exit listener would become
    // stale and the cleanup path would never run.
    this.processEpoch = 0;
    // disconnecting is the orthogonal "we're tearing down" flag. It
    // guards the SIGKILL escalation timer but does NOT block the exit
    // handler — we still want codex.app_server.exit to fire.
    this.disconnecting = false;
    // childExited is set by _handleChildExit when the real exit lands.
    // It is the authoritative signal for "is the process still alive"
    // (Node's ChildProcess.killed is "signal sent", not "process
    // exited", so we cannot rely on it).
    this.childExited = false;
    this.forceKillTimer = null;
    this.forceKillMs = options.forceKillMs ?? CODEX_FORCE_KILL_MS;
    // Test seams: spawnFn / createInterfaceFn let unit tests inject a
    // fake child and a fake readline without spawning a real Codex.
    // Stage 8.6: default spawnFn is now spawnCommand (which applies
    // SPAWN_DEFAULTS = { shell: false, windowsHide: true }). The 30
    // existing tests inject their own spawnFn and are unaffected.
    this.spawnFn = options.spawnFn ?? spawnCommand;
    this.createInterfaceFn = options.createInterfaceFn ?? createInterface;
  }

  onEvent(handler) {
    this.eventHandler = handler;
  }

  onApproval(handler) {
    this.approvalHandler = handler;
  }

  onServerRequest(handler) {
    this.serverRequestHandler = handler;
  }

  async connect({ cwd = process.cwd(), env = process.env, modelProvider = null, configArgs = [], throwOnInitError = false } = {}) {
    // Stage 8.0A: pass `--listen stdio://` to match happy's reference
    // (codexAppServerClient.ts:394). Pre-0.100 Codex CLIs never reach
    // this line because isCodexAppServerAvailable() returns false.
    // Stage 8.1: build a fresh childEnv so we never mutate process.env.
    // The RUST_LOG filter suppresses noisy codex_core::rollout::list logs
    // unless the user has set their own value.
    const childEnv = inheritSystemProxyEnv({ ...env, RUST_LOG: env.RUST_LOG || CODEX_ROLLOUT_RUST_LOG });
    // Stage 8.4: increment processEpoch at the top of connect() so all
    // listeners registered below share the same epoch and are atomically
    // invalidated if connect() is called again. disconnect() must not
    // touch this — see the field comment.
    this.processEpoch += 1;
    const epoch = this.processEpoch;
    this.disconnecting = false;
    this.childExited = false;
    const args = ["app-server"];
    args.push(...buildCodexModelProviderConfigArgs(modelProvider));
    for (const [key, value] of Array.isArray(configArgs) ? configArgs : []) {
      if (!key || value == null) continue;
      args.push("-c", `${String(key)}=${String(value)}`);
    }
    args.push("--listen", "stdio://");
    this.child = this.spawnFn("codex", args, {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.readline = this.createInterfaceFn({ input: this.child.stdout });
    this.readline.on("line", (line) => {
      if (!this._isCurrentEpoch(epoch)) return;
      this.handleLine(line);
    });
    this.child.stderr.on("data", (data) => {
      if (!this._isCurrentEpoch(epoch)) return;
      this.eventHandler?.({ type: "codex.stderr", data: data.toString("utf8") });
    });

    this.child.on("error", () => this._handleChildExit({ code: null, signal: null, epoch }));
    this.child.on("exit", (code, signal) => {
      if (!this._isCurrentEpoch(epoch)) return;
      this._handleChildExit({ code, signal, epoch });
    });

    try {
      const initialized = await this.request("initialize", {
        clientInfo: { name: "originrouter", title: "OriginRouter", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      // Stage 8.4: gate the ready signal on the epoch. If a fast
      // disconnect() (or a fast crash) happens during initialize, the
      // connect-time epoch no longer matches this processEpoch and we
      // skip _emitReady. _handleChildExit has already done the
      // cleanup and emitted codex.app_server.exit.
      if (this._isCurrentEpoch(epoch) && !this.disconnecting && !this.childExited) {
        this.runtimeVersion = String(initialized?.userAgent || "").match(/\/(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)/)?.[1] || "";
        this._emitReady();
      }
    } catch (error) {
      if (this._isCurrentEpoch(epoch) && !this.disconnecting && !this.childExited) {
        this._emitInitError(error.message);
      }
      if (throwOnInitError && this._isCurrentEpoch(epoch) && !this.disconnecting) {
        throw error;
      }
    }
  }

  // Stage 8.1: signal readiness to the relay once the handshake succeeds.
  // The eventMapper turns this into `agent.ready` for downstream consumers.
  _emitReady() {
    this.eventHandler?.({ type: "codex.initialized" });
  }

  _emitInitError(message) {
    this.eventHandler?.({ type: "codex.initialize.error", message });
  }

  // ---- Stage 8.4 lifecycle helpers ----

  // True when the captured epoch still matches the current epoch. Every
  // async callback that captured an epoch at registration time should
  // gate on this before doing anything.
  _isCurrentEpoch(epoch) {
    return epoch === this.processEpoch;
  }

  // Reject all pending RPC with a uniform error and clear the map. Used
  // by both _handleChildExit (crash) and disconnect() (graceful).
  _rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  // Clear every entry in _approvalTimers. Accepts both the Stage 8.4
  // { timer, epoch } shape and the legacy raw-handle shape, so a unit
  // test that hand-builds a timer can drive this helper without an
  // epoch stamp.
  _clearApprovalTimers() {
    for (const entry of this._approvalTimers.values()) {
      const timer = entry?.timer ?? entry;
      if (timer) clearTimeout(timer);
    }
    this._approvalTimers.clear();
  }

  _resetTurnState() {
    this.completedTurnIds.clear();
    this.completedTurnOrder.length = 0;
    this.turnOpen = false;
    this.currentTurnId = null;
    this.openTurns.clear();
    this.turnThreads.clear();
    this.interruptingTurns.clear();
  }

  // Stage 8.4: the single cleanup point for child exit. Rejects pending
  // RPC, clears approval timers, resets turn state, clears the
  // force-kill timer (if any), sets childExited so the SIGKILL
  // escalation can short-circuit, and emits the structured
  // codex.app_server.exit event. The eventMapper renders this as
  // `agent.adapter.status { state: "exited" }` for the relay.
  _handleChildExit({ code, signal, epoch }) {
    if (!this._isCurrentEpoch(epoch)) return;
    this.childExited = true;
    this.disconnecting = false;
    if (this.forceKillTimer) {
      clearTimeout(this.forceKillTimer);
      this.forceKillTimer = null;
    }
    this._rejectPending(
      new Error(`codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`),
    );
    this._clearApprovalTimers();
    this._resetTurnState();
    this.eventHandler?.({
      type: "codex.app_server.exit",
      code,
      signal,
      epoch,
    });
  }

  request(method, params = {}) {
    // Stage 8.4: capture the epoch on entry. A response that arrives
    // after a new connect() has bumped processEpoch will see a stale
    // pending.epoch and be ignored. The timeout also gates on it.
    const epoch = this.processEpoch;
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    // Stage 8.1: refuse to write after disconnect so callers see a clean
    // rejection rather than a synchronous write error.
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error("codex app-server disconnected before request"));
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    return new Promise((resolve, reject) => {
      // Stage 8.1: store the timer handle so handleLine / disconnect can
      // clear it. Without this the timer can fire after the response
      // already arrived, surfacing a spurious timeout error.
      const timer = setTimeout(() => {
        if (!this._isCurrentEpoch(epoch)) return;
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`codex app-server request timeout: ${method}`));
        }
      }, this.rpcTimeoutMs);
      this.pending.set(id, { resolve, reject, method, timer, epoch });
    });
  }

  startThread(params = {}) {
    return this.request("thread/start", params);
  }

  resumeThread(threadId, params = {}) {
    return this.request("thread/resume", { threadId, ...params });
  }

  startTurn(params = {}) {
    return this.request("turn/start", params);
  }

  interruptTurn(threadId, turnId) {
    // Codex may publish thread idle before its definitive turn/completed
    // notification. Once interruption is requested, idle alone is not proof
    // that the turn ended normally (or even that interruption succeeded).
    if (turnId) this.interruptingTurns.add(turnId);
    return this.request("turn/interrupt", { threadId, turnId }).catch((error) => {
      if (turnId) this.interruptingTurns.delete(turnId);
      throw error;
    });
  }

  updateThreadSettings(params = {}) {
    return this.request("thread/settings/update", params);
  }

  // ---- Slash-command surface RPCs ----
  //
  // These back the daemon's slash-command router: the commands the App can
  // type are resolved here rather than injected into a TUI that may not
  // exist on this session.

  forkThread(threadId, params = {}) {
    return this.request("thread/fork", { threadId, ...params });
  }

  injectItems(threadId, items) {
    return this.request("thread/inject_items", { threadId, items });
  }

  unsubscribeThread(threadId) {
    return this.request("thread/unsubscribe", { threadId });
  }

  compactThread(threadId) {
    return this.request("thread/compact/start", { threadId });
  }

  setThreadName(threadId, name) {
    return this.request("thread/name/set", { threadId, name });
  }

  readThread(threadId, params = {}) {
    return this.request("thread/read", { threadId, ...params });
  }

  getThreadGoal(threadId) {
    return this.request("thread/goal/get", { threadId });
  }

  setThreadGoal(threadId, params = {}) {
    return this.request("thread/goal/set", { threadId, ...params });
  }

  clearThreadGoal(threadId, params = {}) {
    return this.request("thread/goal/clear", { threadId, ...params });
  }

  listBackgroundTerminals(threadId, params = {}) {
    return this.request("thread/backgroundTerminals/list", { threadId, ...params });
  }

  terminateBackgroundTerminal(threadId, processId) {
    return this.request("thread/backgroundTerminals/terminate", {
      threadId,
      processId,
    });
  }

  mcpServerStatus(params = {}) {
    return this.request("mcpServerStatus/list", params);
  }

  accountUsage(params = {}) {
    return this.request("account/usage/read", params);
  }

  gitDiff(cwd) {
    return this.request("gitDiffToRemote", { cwd });
  }

  respond(id, result = {}) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  respondError(id, code, message) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    })}\n`);
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.eventHandler?.({ type: "codex.raw", data: line });
      return;
    }

    const hasRpcId = typeof message.id === "number" || typeof message.id === "string";
    if (hasRpcId && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      // Stage 8.4: drop stale responses from a previous child. The
      // pending entry's epoch was captured when the request was sent;
      // if a new connect() has bumped processEpoch since then, this
      // response belongs to the dead process. Clear the timer (so it
      // can't fire later) and ignore the payload.
      if (pending.epoch !== this.processEpoch) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        return;
      }
      // Stage 8.1: clear the RPC timeout timer so it can't fire after resolution.
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || "Codex app-server error"));
      else pending.resolve(message.result);
      return;
    }

    if (hasRpcId && message.method) {
      this.handleServerRequest(message.id, message.method, message.params || {}).catch((error) => {
        this.eventHandler?.({ type: "codex.approval.error", method: message.method, message: error.message });
        this.respondError(message.id, -32601, error.message || "Unsupported Codex server request");
      });
      return;
    }

    this.handleNotification(message);
  }

  mapDecisionToWire(decision, legacy = false) {
    // Stage 8.0A: thin wrapper around the pure helper in decisionMapping.js.
    // Kept here as a class method so existing internal call sites
    // (`this.mapDecisionToWire` from handleServerRequest) and external
    // consumers (tests/adapters.test.js) are unchanged.
    return mapDecisionToWireImpl(decision, legacy);
  }

  async requestApproval(params) {
    if (!this.approvalHandler) return "denied";
    return this.approvalHandler(params);
  }

  // ---- Stage 8.1 helpers ----

  isAbortStatus(status) {
    return status === "interrupted" || status === "cancelled" || status === "canceled" || status === "aborted";
  }

  extractTurnId(params) {
    return params.turn?.id || params.turnId || params.turn_id || null;
  }

  extractTurnStatus(params) {
    return params.turn?.status || params.status || null;
  }

  markProtocol(kind) {
    if (this.notificationProtocol !== kind) {
      this.notificationProtocol = kind;
      return true;
    }
    return false;
  }

  isRawLifecycleMethod(method) {
    return method === "turn/started" || method === "turn/completed" || method === "thread/status/changed";
  }

  isRawItemMethod(method) {
    return method === "item/started" || method === "item/completed";
  }

  closeTurnIfOpen({ turnId, threadId = null, status = "complete", error = null, source }) {
    // Resolve the thread this turn belongs to. A notification may name only
    // the turn, so open turns are indexed both ways. A turn whose thread the
    // notification never named sits under a null key — `Map` takes it, so an
    // unnamed notification still finds it.
    const resolvedThreadId =
      threadId
      ?? (turnId ? this.turnThreads.get(turnId) : undefined)
      ?? (this.openTurns.size === 1 ? [...this.openTurns.keys()][0] : null);
    const openTurnId = this.openTurns.get(resolvedThreadId) ?? null;
    // Allow close when we have a turnId even if no open turn is tracked (the
    // turn/started may have been missed or we attached late). The dedup
    // invariant is preserved by `completedTurnIds`.
    if (openTurnId == null && !turnId) return;
    // A close that names no turn adopts the open turn it resolved to, so the
    // dedup set and the emitted event carry the real id.
    if (turnId == null) turnId = openTurnId;
    if (turnId && this.completedTurnIds.has(turnId)) {
      // A late duplicate from the previous turn must not clear a newer turn.
      return;
    }
    if (turnId && openTurnId && turnId !== openTurnId) return;
    if (turnId) {
      this.completedTurnIds.add(turnId);
      this.completedTurnOrder.push(turnId);
      // Bounded FIFO: drop oldest once we exceed COMPLETED_TURN_CAP unique
      // turns. Long-running daemons stay within ~1000 unique turn ids.
      while (this.completedTurnOrder.length > COMPLETED_TURN_CAP) {
        const oldest = this.completedTurnOrder.shift();
        this.completedTurnIds.delete(oldest);
      }
    }
    this.openTurns.delete(resolvedThreadId);
    if (turnId) this.turnThreads.delete(turnId);
    // Legacy mirrors: an open turn exists on some thread. Readers that need
    // the main thread specifically gate on the event's thread_id instead.
    this.currentTurnId = this.openTurns.size
      ? [...this.openTurns.values()][0]
      : null;
    this.turnOpen = this.openTurns.size > 0;
    const aborted = this.isAbortStatus(status);
    this.eventHandler?.({
      type: aborted ? "turn_aborted" : "task_complete",
      turn_id: turnId,
      thread_id: resolvedThreadId,
      status,
      error,
      source,
    });
  }

  denyPayloadFor(approvalType, legacy) {
    if (approvalType === "mcp") return { action: "decline", content: null, _meta: null };
    if (legacy) return { decision: "denied" };
    return { decision: "decline" };
  }

  async withApprovalTimeout({ id, method, callId, approvalType, legacy, fn }) {
    // Single `responded` flag. The timeout promise and the user-decision
    // promise race; whichever wins writes exactly one response. A late
    // `fn()` result after the timeout already responded is dropped.
    // Stage 8.4: capture the current epoch so a crash (which clears
    // _approvalTimers) and a stale timeout (from a previous child)
    // are both no-ops.
    const epoch = this.processEpoch;
    let responded = false;
    // `approvalTimeoutMs` of 0 means "no backstop of our own": the user asked
    // for no deadline on this request, so arming one here would deny a
    // permission they never refused. Codex's own `autoResolutionMs` still
    // applies — that deadline is the upstream runtime's, not ours.
    //
    // A null timer flows through the rest of this function unchanged:
    // `clearTimeout(null)` is a no-op and `_clearApprovalTimers` already
    // guards on `if (timer)`.
    const timer = this.approvalTimeoutMs > 0
      ? setTimeout(() => {
        if (responded) return;
        if (!this._isCurrentEpoch(epoch)) {
          this._approvalTimers.delete(id);
          return;
        }
        responded = true;
        this.eventHandler?.({
          type: "codex.approval.timeout",
          method,
          callId, // same callId the UI used to create the permission card
          approvalType,
        });
        this.respond(id, this.denyPayloadFor(approvalType, legacy));
      }, this.approvalTimeoutMs)
      : null;
    this._approvalTimers.set(id, { timer, epoch });
    try {
      const result = await fn();
      if (responded) return;
      if (!this._isCurrentEpoch(epoch) || this.disconnecting || this.childExited) {
        clearTimeout(timer);
        this._approvalTimers.delete(id);
        return;
      }
      responded = true;
      clearTimeout(timer);
      this._approvalTimers.delete(id);
      this.respond(id, result);
    } catch (error) {
      if (!this._isCurrentEpoch(epoch) || this.disconnecting || this.childExited) {
        clearTimeout(timer);
        this._approvalTimers.delete(id);
        return;
      }
      if (!responded) {
        responded = true;
        clearTimeout(timer);
        this._approvalTimers.delete(id);
      }
      throw error;
    }
  }

  async handleServerRequest(id, method, params) {
    if (this.serverRequestHandler) {
      const result = await this.serverRequestHandler({ id, method, params });
      if (result !== CODEX_SERVER_REQUEST_CLOSED) this.respond(id, result ?? {});
      return;
    }
    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      const legacy = method === "execCommandApproval";
      const callId = params.itemId || params.callId || String(id);
      // Stage 8.1: wrap in withApprovalTimeout so a non-responding user
      // produces a single deny response + codex.approval.timeout event.
      await this.withApprovalTimeout({
        id, method, callId,
        approvalType: "exec", legacy,
        fn: async () => {
          const decision = await this.requestApproval({
            method,
            type: "exec",
            callId,
            command: params.command,
            cwd: params.cwd,
            reason: params.reason,
            input: params,
          });
          return { decision: this.mapDecisionToWire(decision, legacy) };
        },
      });
      return;
    }

    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      const legacy = method === "applyPatchApproval";
      const callId = params.itemId || params.callId || String(id);
      await this.withApprovalTimeout({
        id, method, callId,
        approvalType: "patch", legacy,
        fn: async () => {
          const decision = await this.requestApproval({
            method,
            type: "patch",
            callId,
            fileChanges: params.fileChanges,
            reason: params.reason,
            input: params,
          });
          return { decision: this.mapDecisionToWire(decision, legacy) };
        },
      });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      const callId = `${params.serverName || "mcp"}:${id}`;
      await this.withApprovalTimeout({
        id, method, callId,
        approvalType: "mcp", legacy: false,
        fn: async () => {
          const decision = await this.requestApproval({
            method,
            type: "mcp",
            callId,
            serverName: params.serverName,
            message: params.message,
            input: params,
          });
          const action = decision === "approved" || decision === "approved_for_session" || decision === "accept" || decision === "acceptForSession"
            ? "accept"
            : decision === "abort" || decision === "cancel"
              ? "cancel"
              : "decline";
          return { action, content: action === "accept" ? {} : null, _meta: null };
        },
      });
      return;
    }

    this.eventHandler?.({ type: "codex.server_request", method, params });
    this.respond(id, {});
  }

  handleNotification(message) {
    const method = message.method;
    const params = message.params || {};

    // Stage 8.1: lifecycle-only protocol lock.
    // The legacy `codex/event` wrapper carries its own `type` field on
    // `params.msg`. We only suppress cross-channel lifecycle duplicates
    // (`task_started` / `task_complete` / `turn_aborted`); other event
    // types still pass through either side.
    if ((method === "codex/event" || method?.startsWith("codex/event/")) && params.msg) {
      const lifecycleTypes = ["task_started", "task_complete", "turn_aborted"];
      const isLifecycleWrapper = lifecycleTypes.includes(params.msg?.type);
      if (this.notificationProtocol === "raw" && isLifecycleWrapper) {
        // raw lock set and this legacy wrapper would duplicate a lifecycle event — drop it
        return;
      }
      if (isLifecycleWrapper) this.markProtocol("legacy");
      const thread = params.msg.thread_id || params.threadId || params.conversationId;
      this.eventHandler?.(thread ? { ...params.msg, thread_id: thread } : params.msg);
      return;
    }

    // Mark raw on first lifecycle raw method. Item/* never marks protocol.
    // If the legacy channel already won, suppress raw lifecycle events to
    // avoid double lifecycle emission. (The wrapper branch above handles
    // the symmetric case — legacy wrappers dropped under raw lock.)
    if (this.isRawLifecycleMethod(method)) {
      if (this.notificationProtocol === "legacy") return;
      this.markProtocol("raw");
    }

    if (method === "turn/started") {
      const turnId = this.extractTurnId(params);
      const threadId = params.threadId || params.thread?.id || null;
      if (turnId) {
        this.turnThreads.set(turnId, threadId);
        this.openTurns.set(threadId, turnId);
      }
      this.currentTurnId = turnId;
      this.turnOpen = true;
      this.eventHandler?.({ type: "task_started", turn_id: turnId, thread_id: threadId });
      return;
    }

    if (method === "turn/completed") {
      const turnId = this.extractTurnId(params);
      if (turnId) this.interruptingTurns.delete(turnId);
      const status = this.extractTurnStatus(params) || "complete";
      const error = params.turn?.error || params.error || null;
      this.closeTurnIfOpen({
        turnId,
        threadId: params.threadId || params.thread?.id || null,
        status,
        error,
        source: "turn/completed",
      });
      return;
    }

    // Stage 8.1: idle fallback. Some Codex flows end without an explicit
    // turn/completed; the thread-level status flip is the alternative signal.
    if (method === "thread/status/changed") {
      const threadId = params.threadId || params.thread?.id || null;
      const statusType = params.status?.type || params.status;
      // An unnamed idle still closes the one open turn, whatever thread key
      // it sits under; a named idle only closes that thread's turn.
      const openTurnId = this.openTurns.get(threadId)
        ?? (threadId == null && this.openTurns.size === 1
          ? [...this.openTurns.values()][0]
          : null);
      if (statusType === "idle" && openTurnId && !this.interruptingTurns.has(openTurnId)) {
        this.closeTurnIfOpen({
          turnId: openTurnId,
          threadId,
          status: "complete",
          error: null,
          source: "thread/status/changed idle",
        });
      }
      this.eventHandler?.({ type: "codex.notification", method, params });
      return;
    }

    if (method === "thread/tokenUsage/updated" && params.tokenUsage) {
      this.eventHandler?.({
        type: "token_count",
        thread_id: params.threadId || null,
        ...params.tokenUsage,
      });
      return;
    }

    if (method === "item/started" && params.item?.type === "commandExecution") {
      const item = params.item;
      this.eventHandler?.({
        type: "exec_command_begin",
        call_id: item.id,
        thread_id: params.threadId || null,
        command: item.command,
        cwd: item.cwd,
      });
      return;
    }

    if (method === "item/completed" && params.item?.type === "commandExecution") {
      const item = params.item;
      this.eventHandler?.({
        type: "exec_command_end",
        call_id: item.id,
        thread_id: params.threadId || null,
        command: item.command,
        cwd: item.cwd,
        output: item.aggregatedOutput || "",
        exit_code: item.exitCode,
        status: item.status,
      });
      return;
    }

    if (method === "item/started" && params.item?.type === "fileChange") {
      const item = params.item;
      this.eventHandler?.({
        type: "patch_apply_begin",
        call_id: item.id,
        thread_id: params.threadId || null,
        changes: item.changes ?? [],
      });
      return;
    }

    if (method === "item/completed" && params.item?.type === "fileChange") {
      const item = params.item;
      this.eventHandler?.({
        type: "patch_apply_end",
        call_id: item.id,
        thread_id: params.threadId || null,
        changes: item.changes ?? [],
        status: item.status,
        success: item.status === "completed",
      });
      return;
    }

    if (method === "item/completed" && params.item?.type === "agentMessage") {
      const item = params.item;
      const threadId = params.threadId || null;
      this.eventHandler?.({
        type: "agent_message",
        message: item.text || "",
        item_id: item.id,
        thread_id: threadId,
        phase: item.phase,
      });
      // Stage 8.1: close the turn on a final-ish agent message. The
      // predicate is intentionally narrow — Codex can mark intermediate
      // items with `status: "completed"` during streaming. Close only on
      // an explicit final-phase marker with text, or `status:completed`
      // with no phase (non-streaming CLI variant).
      const hasFinalPhase = item.phase === "final" || item.phase === "final_answer";
      const completedNoPhase = item.status === "completed" && item.phase === undefined;
      const hasText = typeof item.text === "string" && item.text.length > 0;
      const isFinal = (hasFinalPhase && hasText) || completedNoPhase;
      if (isFinal) {
        this.closeTurnIfOpen({
          turnId: params.turnId || this.openTurns.get(threadId),
          threadId,
          status: "complete",
          error: null,
          source: "item/completed agentMessage",
        });
      }
      return;
    }

    this.eventHandler?.({ type: "codex.notification", method, params });
  }

  disconnect() {
    // Stage 8.4: idempotent. A second call is a no-op. The
    // `disconnecting` flag is the only state we touch on the first
    // call BEFORE deciding what to do — it is also reset by
    // _handleChildExit when the real exit lands, so a fast crash
    // after a disconnect() still calls _handleChildExit cleanly.
    if (this.disconnecting) return;
    this.disconnecting = true;

    const child = this.child;
    const epoch = this.processEpoch;

    this.readline?.close();
    this._rejectPending(new Error("codex app-server disconnected"));
    this._clearApprovalTimers();
    this._resetTurnState();

    // processEpoch is intentionally NOT touched here. The exit
    // listener registered at connect() time still uses the current
    // epoch, so the real exit fires _handleChildExit which clears
    // forceKillTimer. Bumping the epoch here would orphan the
    // cleanup path (see processEpoch field comment).
    if (!child || this.childExited) return;

    try { child.kill("SIGTERM"); } catch {}

    // Stage 8.4: SIGKILL escalation. We gate on this.childExited
    // (set by _handleChildExit), NOT on Node's ChildProcess.killed
    // which is "signal sent" and would always be true after the
    // SIGTERM above. The try/catch swallows ESRCH if the process
    // is already gone.
    this.forceKillTimer = setTimeout(() => {
      if (this.childExited) return;
      if (process.platform === "win32" && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          spawnCommand("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
          }).unref?.();
        } catch {}
      }
      try { child.kill("SIGKILL"); } catch {}
      this.eventHandler?.({ type: "codex.app_server.force_kill", epoch });
    }, this.forceKillMs);
  }
}
