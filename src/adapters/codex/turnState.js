// Native notifications and turn/start responses may cross in flight.
// A late completion or response must not clear/revive a different active turn.
export class CodexTurnState {
  constructor() { this.finished = new Set(); }
  observe(event, currentTurnId, threadId) {
    const eventThread = event.thread_id || event.params?.threadId;
    if (threadId && eventThread && eventThread !== threadId) return { accepted: false, currentTurnId };
    const id = event.turn_id || event.params?.turnId;
    if (event.type === 'task_started') {
      if (id && this.finished.has(id)) return { accepted: false, currentTurnId };
      return { accepted: true, currentTurnId: id || currentTurnId };
    }
    if (id) {
      const duplicate = this.finished.has(id);
      this.finished.add(id);
      while (this.finished.size > 128) this.finished.delete(this.finished.values().next().value);
      if (duplicate || (currentTurnId && id !== currentTurnId)) return { accepted: false, currentTurnId };
    }
    return { accepted: true, currentTurnId: null };
  }
  acknowledgeStart(id, currentTurnId) {
    if (!id || this.finished.has(id)) return currentTurnId;
    return currentTurnId || id;
  }
}

function normalizeCodexThreadStatus(status) {
  const type = String(status?.type ?? status ?? '').trim().toLowerCase();
  const activeFlags = Array.isArray(status?.activeFlags)
    ? status.activeFlags.map(f => String(f || '').trim())
    : [];
  const active = type === 'active';
  const waiting = activeFlags.includes('waitingOnApproval')
    ? 'waiting_approval'
    : activeFlags.includes('waitingOnUserInput')
      ? 'waiting_input'
      : '';
  return { type, active, waiting };
}

/**
 * Level-triggered authoritative state tracker fed directly by Codex's
 * `thread/status/changed` notifications for both the root thread and any
 * spawned subagent child threads.
 */
export class CodexAuthoritativeThreadTracker {
  constructor() {
    this.mainThreadId = null;
    this.mainActive = false;
    this.mainWaiting = '';
    this.activeChildren = new Set();
    this.lastPublished = 'idle';
  }

  reset(mainThreadId, initialStatus = null) {
    this.mainThreadId = mainThreadId ? String(mainThreadId) : null;
    this.mainActive = false;
    this.mainWaiting = '';
    this.activeChildren.clear();
    this.lastPublished = 'idle';
    if (initialStatus) {
      return this.observeStatus(this.mainThreadId, initialStatus);
    }
    return { changed: false, state: 'idle', hasActiveChildren: false, mainActive: false };
  }

  setMainThreadId(mainThreadId) {
    this.mainThreadId = mainThreadId ? String(mainThreadId) : null;
    if (this.mainThreadId) this.activeChildren.delete(this.mainThreadId);
  }

  clearChild(childThreadId) {
    if (!childThreadId || childThreadId === this.mainThreadId) {
      return { changed: false, state: this.effectiveState(), hasActiveChildren: this.hasActiveChildren(), mainActive: this.mainActive };
    }
    this.activeChildren.delete(String(childThreadId));
    return this._commit();
  }

  hasActiveChildren() {
    return this.activeChildren.size > 0;
  }

  effectiveState() {
    if (this.mainWaiting) return this.mainWaiting;
    if (this.mainActive || this.activeChildren.size > 0) return 'running';
    return 'idle';
  }

  _commit() {
    const state = this.effectiveState();
    const changed = state !== this.lastPublished;
    this.lastPublished = state;
    return {
      changed,
      state,
      hasActiveChildren: this.activeChildren.size > 0,
      mainActive: this.mainActive,
    };
  }

  observeStatus(notifiedThreadId, status, { ignoreThreadIds = [] } = {}) {
    const id = notifiedThreadId ? String(notifiedThreadId) : '';
    if (id && ignoreThreadIds.includes(id)) {
      return { changed: false, state: this.effectiveState(), hasActiveChildren: this.hasActiveChildren(), mainActive: this.mainActive };
    }
    const parsed = normalizeCodexThreadStatus(status);
    if (!parsed.type) {
      return { changed: false, state: this.effectiveState(), hasActiveChildren: this.hasActiveChildren(), mainActive: this.mainActive };
    }
    if (!id || !this.mainThreadId || id === this.mainThreadId) {
      this.mainActive = parsed.active;
      this.mainWaiting = parsed.active ? parsed.waiting : '';
    } else if (parsed.active) {
      this.activeChildren.add(id);
    } else {
      this.activeChildren.delete(id);
    }
    return this._commit();
  }
}
