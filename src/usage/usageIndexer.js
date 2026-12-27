import { open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setImmediate as yieldToDaemon } from "node:timers/promises";

import { getProxySnapshot } from "../context/proxyPayloadTap.js";
import { deviceUsage } from "./usageDevice.js";
import { usageParsers } from "./parsers/index.js";
import { dateKey, isoTime, knownCount } from "./usageTypes.js";

const readSize = 256 * 1024;
const anchorSize = 128;
const turnEndEvents = new Set(["agent.usage", "agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"]);

function initialState(file) {
  return {
    lineIndex: 0,
    meta: { nativeSessionId: file.nativeSessionId, parentSessionId: file.parentSessionId ?? null },
    turns: [], tools: [], compactions: [],
  };
}

async function anchor(handle, position, length) {
  if (length === 0) return "";
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await handle.read(bytes, 0, length, position);
  return bytes.toString("base64", 0, bytesRead);
}

function modelName(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function routeCost(event) {
  const amountMicros = knownCount(event?.amountMicros);
  const currency = event?.currency;
  return event?.costSource === "configured" && amountMicros !== null && /^[A-Z]{3}$/.test(currency)
    ? { amountMicros, currency, costSource: event.costSource }
    : null;
}

export class UsageIndexer {
  constructor({ ledger, registry = null, catalog = null, parsers = usageParsers(),
    deviceId = () => null, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, now = () => new Date(), onScan = null, onSessionRefresh = null }) {
    this.ledger = ledger;
    this.registry = registry;
    this.catalog = catalog;
    this.parsers = parsers;
    this.timeZone = timeZone;
    this.deviceId = deviceId;
    this.now = now;
    this.onScan = onScan;
    this.onSessionRefresh = onSessionRefresh;
    this.indexing = true;
    this.closed = false;
    this.runningFiles = new Map();
    this.runningSessions = new Map();
    this.discovered = new Map();
  }

  start() {
    this.startTimer = setTimeout(() => { void this.scan().catch(() => {}); }, 2500);
    this.interval = setInterval(() => { void this.scan().catch(() => {}); }, 300_000);
    this.startTimer.unref();
    this.interval.unref();
    return this;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.startTimer);
    clearInterval(this.interval);
    await Promise.allSettled([this.fullScan, this.discovery, ...this.runningSessions.values(), ...this.runningFiles.values()]);
  }

  async discover() {
    if (this.discovery) return this.discovery;
    this.discovery = this.#discover().finally(() => { this.discovery = null; });
    return this.discovery;
  }

  async #discover() {
    const files = new Map();
    const complete = new Set();
    for (const [agent, parser] of Object.entries(this.parsers)) {
      const metadata = new Map();
      try {
        for await (const file of parser.files()) {
          if (this.closed) return { files, complete };
          const root = file.metadataRoot;
          if (!metadata.has(root)) metadata.set(root, await parser.metadata?.(root) || new Map());
          files.set(file.path, { ...file, parser, agent, metadata: metadata.get(root) });
        }
        complete.add(agent);
      } catch {
        // A temporarily inaccessible root must not invalidate indexed history.
        for (const [path, file] of this.discovered) {
          if (file.agent === agent && !files.has(path)) files.set(path, file);
        }
      }
    }
    this.discovered = files;
    return { files, complete };
  }

  async scan() {
    if (this.closed) return;
    if (this.fullScan) return this.fullScan;
    this.fullScan = this.#scan().finally(() => { this.fullScan = null; });
    return this.fullScan;
  }

  async #scan() {
    const { files, complete } = await this.discover();
    // Check pending rolls before reading large, unrelated histories.
    for (const file of [...files.values()].sort((a, b) => Number(Boolean(this.ledger.file(b.path))) - Number(Boolean(this.ledger.file(a.path))))) {
      if (this.closed) return;
      try { await this.indexFile(file); } catch {}
      await yieldToDaemon();
    }
    if (this.closed) return;
    for (const agent of complete) {
      for (const path of this.ledger.indexedPaths(agent)) {
        if (!files.has(path) && !this.discovered.has(path) && !this.runningFiles.has(path)) this.ledger.removeFile(path);
      }
    }
    this.indexing = false;
    if (complete.size === Object.keys(this.parsers).length) await this.onScan?.();
  }

  indexFile(file) {
    if (this.closed) return;
    if (this.runningFiles.has(file.path)) return this.runningFiles.get(file.path);
    const pending = this.#indexFile(file).finally(() => this.runningFiles.delete(file.path));
    this.runningFiles.set(file.path, pending);
    return pending;
  }

  async #indexFile(file) {
    let handle;
    try { handle = await open(file.path, "r"); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      if (!this.closed) this.ledger.removeFile(file.path);
      return;
    }
    try {
      const stat = await handle.stat();
      if (this.closed || !stat.isFile()) return;
      const prior = this.ledger.file(file.path);
      const oldState = prior && JSON.parse(prior.parser_state_json);
      const anchorLength = Math.min(prior?.byte_offset ?? 0, anchorSize);
      const sameIdentity = oldState?.inode === stat.ino && oldState.dev === stat.dev;
      const compatible = sameIdentity && prior.parser_version === file.parser.version && oldState.timeZone === this.timeZone;
      const unchanged = compatible && stat.size === prior.file_size && stat.mtimeMs === prior.mtime_ms;
      const append = compatible && stat.size > prior.file_size && stat.size >= prior.byte_offset
        && oldState.head === await anchor(handle, 0, anchorLength)
        && oldState.tail === await anchor(handle, prior.byte_offset - anchorLength, anchorLength);
      const rebuild = !unchanged && !append;
      const state = rebuild ? initialState(file) : oldState;
      const records = new Map();
      let offset = rebuild ? 0 : prior.byte_offset;
      if (!unchanged) {
        offset = await this.#readLines(handle, file, offset, stat.size, state, records);
        if (this.closed) return;
        const length = Math.min(offset, anchorSize);
        state.head = await anchor(handle, 0, length);
        state.tail = await anchor(handle, offset - length, length);
        state.inode = stat.ino;
        state.dev = stat.dev;
        state.timeZone = this.timeZone;
        const after = await handle.stat();
        if (after.size < stat.size || (after.size === stat.size && after.mtimeMs !== stat.mtimeMs)) return;
      }
      if (this.closed) return;
      const id = state.meta.nativeSessionId;
      if (this.catalog?.isDeletedIdentity?.({ agent: file.agent, nativeSessionId: id })) {
        this.ledger.removeFile(file.path);
        return;
      }
      const extra = file.metadata?.get(id) || oldState?.extra || {};
      const origin = this.catalog?.conversationIdForNativeSession?.(file.agent, id) ? "originrouter" : "native";
      if (unchanged && origin === state.origin && JSON.stringify(extra) === JSON.stringify(state.extra)) return;
      state.extra = extra;
      state.origin = origin;
      this.ledger.writeFile({ path: file.path, agent: file.agent, mtime: stat.mtimeMs,
        size: stat.size, offset, version: file.parser.version, state, records, rebuild });
    } finally {
      await handle.close();
    }
  }

  async #readLines(handle, file, start, end, state, records) {
    const turns = new Set(state.turns);
    const tools = new Set(state.tools);
    const compactions = new Set(state.compactions);
    const register = (set) => (key) => set.add(key || `line:${state.lineIndex}`);
    const buffer = Buffer.allocUnsafe(readSize);
    let position = start;
    let offset = start;
    let fragments = [];
    while (!this.closed && position < end) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(readSize, end - position), position);
      if (!bytesRead) break;
      let lineStart = 0;
      for (let i = 0; i < bytesRead;) {
        const newline = buffer.indexOf(10, i);
        if (newline < 0 || newline >= bytesRead) break;
        const part = buffer.subarray(lineStart, newline);
        const line = fragments.length ? Buffer.concat([...fragments, part]) : part;
        fragments = [];
        state.lineIndex += 1;
        offset = position + newline + 1;
        i = lineStart = newline + 1;
        let row;
        try { row = JSON.parse(line.toString("utf8")); } catch { continue; }
        if (!row || typeof row !== "object") continue;
        const at = isoTime(row.timestamp ?? row.created_at);
        if (at) {
          if (!state.meta.firstAt || at < state.meta.firstAt) state.meta.firstAt = at;
          if (!state.meta.lastAt || at > state.meta.lastAt) state.meta.lastAt = at;
        }
        file.parser.parse(row, state, {
          lineIndex: state.lineIndex,
          tool: register(tools),
          turn: register(turns),
          compact: register(compactions),
          usage: (id, rawModel, value) => {
            if (!at) return;
            const key = String(id);
            records.set(key, { id: key, ordinal: state.lineIndex, recordedAt: at,
              dateKey: dateKey(new Date(at), this.timeZone), rawModel: modelName(rawModel), value });
          },
        });
      }
      if (lineStart < bytesRead) fragments.push(Buffer.from(buffer.subarray(lineStart, bytesRead)));
      position += bytesRead;
      await yieldToDaemon();
    }
    state.turns = [...turns];
    state.tools = [...tools];
    state.compactions = [...compactions];
    return offset;
  }

  refreshOnEvent(notification) {
    if (notification.type !== "event" || !turnEndEvents.has(notification.payload?.type)) return;
    const session = this.registry?.sessions.get(notification.sessionId);
    if (session?.nativeSessionId) {
      void this.refreshSession(session.agent, session.nativeSessionId)
        .then(() => this.onSessionRefresh?.()).catch(() => {});
    }
  }

  refreshSession(agent, id) {
    if (this.closed) return Promise.resolve();
    const key = `${agent}:${id}`;
    if (this.runningSessions.has(key)) return this.runningSessions.get(key);
    const pending = this.#refreshSession(agent, id).finally(() => this.runningSessions.delete(key));
    this.runningSessions.set(key, pending);
    return pending;
  }

  async #refreshSession(agent, id) {
    const parser = this.parsers[agent];
    if (!parser) return;
    const related = new Set([id, ...this.ledger.family(agent, id)]);
    let files = this.discovered;
    const indexedPaths = new Set([...related].flatMap((id) => this.ledger.paths(agent, id)));
    const matches = (file) => file.agent === agent &&
      (related.has(file.nativeSessionId) || indexedPaths.has(file.path));
    if (![...files.values()].some(matches)) ({ files } = await this.discover());
    const known = [...files.values()].filter((file) => file.agent === agent);
    // Each parser can locate new descendants in the narrow native metadata
    // or beneath a known parent, even before the periodic discovery pass.
    const selected = new Map(known.filter(matches).map((file) => [file.path, file]));
    for await (const file of parser.relatedFiles?.(related, known) || []) {
      const descriptor = { ...file, agent, parser };
      selected.set(file.path, descriptor);
      this.discovered.set(file.path, descriptor);
    }
    for (const file of selected.values()) {
      if (this.closed) return;
      await this.indexFile(file);
    }
  }

  deviceUsage(filters) {
    return deviceUsage(this.ledger, {
      timeZone: this.timeZone, now: this.now(), deviceId: this.deviceId(), indexing: this.indexing, filters,
    });
  }

  async sessionUsage(sessionId, agentType = null) {
    if (typeof sessionId !== "string" || !/^[a-zA-Z0-9_:-]{1,191}$/.test(sessionId)) return null;
    const live = this.registry?.sessions.get(sessionId);
    const conversation = this.catalog?.getConversation?.(sessionId);
    if (this.catalog?.isDeletedIdentity?.({ sessionId }) ||
        this.catalog?.isCollaborationConversation?.(sessionId) ||
        live?.sessionKind === "collaboration") return null;
    const nativeSessionId = live?.nativeSessionId || conversation?.native_session_id || sessionId;
    let agent = live?.agent || conversation?.agent_type || agentType;
    if (!agent) {
      const existing = this.ledger.natives(nativeSessionId);
      if (existing.length === 1) agent = existing[0];
      else {
        const { files } = await this.discover();
        const matches = new Set([...files.values()].filter((file) => file.nativeSessionId === nativeSessionId)
          .map((file) => file.agent));
        if (matches.size === 1) [agent] = matches;
      }
    }
    if (!Object.hasOwn(this.parsers, agent) || this.catalog?.isDeletedIdentity?.({ agent, nativeSessionId })) return null;
    const savedId = this.catalog?.conversationIdForNativeSession?.(agent, nativeSessionId);
    if (savedId && this.catalog?.isCollaborationConversation?.(savedId)) return null;
    const catalogId = live?.conversationId || savedId;
    const catalogPath = conversation?.transcript_locator ||
      (catalogId && this.catalog?.getConversationTranscriptLocator?.(catalogId));
    const emptyLive = Boolean(live && this.registry.isLiveSession?.(live)
      && !(live.transcriptPath && existsSync(live.transcriptPath))
      && !(catalogPath && existsSync(catalogPath))
      && this.ledger.paths(agent, nativeSessionId).length === 0
      && ![...this.discovered.values()].some((file) =>
        file.agent === agent && file.nativeSessionId === nativeSessionId));
    if (!emptyLive) await this.refreshSession(agent, nativeSessionId);
    if (this.closed) return null;
    const runtimeUsage = live?.attached ? live.usage : null;
    const context = {};
    if (runtimeUsage) {
      const used = knownCount(runtimeUsage.contextUsedTokens);
      if (used != null) context.usedTokens = used;
      if (Object.hasOwn(runtimeUsage, "contextWindowTokens")) {
        context.windowTokens = knownCount(runtimeUsage.contextWindowTokens);
      }
      const cacheReadTokens = knownCount(runtimeUsage.lastCacheReadTokens);
      const uncachedInputTokens = knownCount(runtimeUsage.lastUncachedInputTokens);
      const cacheWriteTokens = knownCount(runtimeUsage.lastCacheWriteTokens);
      if (cacheReadTokens != null || uncachedInputTokens != null || cacheWriteTokens != null) {
        context.lastInput = { cacheReadTokens, uncachedInputTokens, cacheWriteTokens };
      }
    }
    const data = {
      agent, sessionId, nativeSessionId, indexing: !emptyLive && this.indexing,
      createdAt: live?.startedAt || conversation?.created_at || null,
      context, routedCost: routeCost(live?.usage), origin: live || conversation || savedId ? "originrouter" : "native",
      title: live?.title || conversation?.title, workspacePath: live?.cwd || conversation?.workspace_path,
    };
    const usage = this.ledger.sessionUsage(data) ??
      (live || conversation ? this.ledger.emptySession(data) : null);
    if (!usage) return null;
    const { usedTokens, windowTokens } = usage.context;
    if (getProxySnapshot(sessionId) && usedTokens != null && windowTokens != null && usedTokens > windowTokens) {
      usage.context = { ...usage.context, windowTokens: null, windowUnreliable: true };
    }
    return { ...usage, title: data.title || usage.title, workspacePath: data.workspacePath || usage.workspacePath };
  }
}
