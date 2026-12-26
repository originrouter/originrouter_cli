import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import { homedir } from "node:os";

import Database from "better-sqlite3";

import { setImmediate as yieldToDaemon } from "node:timers/promises";
import { claudeTranscriptPathForSession } from "../runtime/claudeConversationHistory.js";
import { repairAgyCatalog } from "./repairAgyCatalog.js";
import { ensureStateDir } from "./state.js";
import { activeAccountStateDir } from "./accounts.js";
import {
  readAgentSessionTitle,
  readClaudeTranscriptMeta,
  readAgyConversationName,
  looksLikePlaceholderTitle,
  sanitizeFirstPromptPreview,
} from "../agent/agentTitleSource.js";
import { isCollaborationSessionPayload } from "../runtime/agentSessionKind.js";
import { isSessionActivityEvent } from "../local/turnStateTracker.js";
import { agentUserTurnAt, epochSeconds } from "../agent/agentRailClocks.js";
import {
  canonicalRuntimeSubject,
  osProtectionScopeForPath,
  preflightUnattendedWorkspaceAuthorizationAsync,
  requireUnattendedWorkspace,
} from "../runtime/unattendedWorkspaceReadiness.js";
import {
  assertTrustableWorkspacePath,
  canonicalPath,
  collectArtifactPaths,
  eventText,
  iso,
  isWithinPath,
  normalizeStatus,
  publicConversation,
  repositoryRoot,
  safeText,
  stableId,
  workspaceTrustError,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  SCHEMA_VERSION,
} from "./agentCatalogPrimitives.js";

export { workspaceDisplayPath } from "./agentCatalogPrimitives.js";

// A provisional agy run is available by ID to the runtime while it learns its
// identity. Only confirmed conversations belong in history and cloud sync.
const CONFIRMED_HISTORY_SQL = "(c.agent_type <> 'agy' OR c.native_session_id <> '')";

// A live runtime may receive a queued command after a newer rename has landed.
export function isCurrentNativeRename(stateDir, agent, nativeId, title, payload) {
  if (!payload.targetNativeSessionId) return true;
  if (nativeId !== payload.targetNativeSessionId) return false;
  let db;
  try {
    db = new Database(join(stateDir, "agent-catalog.sqlite3"), { readonly: true, fileMustExist: true });
    const row = db.prepare(`SELECT title, title_revision, title_sync_pending, local_title_request
      FROM agent_conversations WHERE agent_type=? AND native_session_id=?`).get(agent, nativeId);
    if (payload.localTitleRequest) return row?.local_title_request === title;
    return row?.title_sync_pending === 1 && row.title_revision === payload.titleRevision && row.title === title;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export class AgentCatalog {
  constructor({ stateDir = ensureStateDir(), dbPath = null, now = () => new Date() } = {}) {
    this.stateDir = activeAccountStateDir(stateDir);
    this.dbPath = dbPath || join(this.stateDir, "agent-catalog.sqlite3");
    this.now = now;
    this.db = new Database(this.dbPath);
    this.db.function("is_placeholder_title", { deterministic: true }, (title, agent) =>
      Number(looksLikePlaceholderTitle(title, agent)));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.installSchema();
    try { chmodSync(this.dbPath, 0o600); } catch {}
  }

  installSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS catalog_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_conversation_deletions (
        conversation_id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        local_cleaned INTEGER NOT NULL DEFAULT 0,
        pending_cloud INTEGER NOT NULL DEFAULT 0,
        next_cloud_attempt INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_conversation_deletion_aliases (
        kind TEXT NOT NULL,
        identifier TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES agent_conversation_deletions(conversation_id),
        PRIMARY KEY (kind, identifier)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_os_scope_grants (
        scope_id TEXT NOT NULL,
        device_id TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        granted_at TEXT NOT NULL,
        PRIMARY KEY (device_id, scope_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_catalog_insert_queue (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_catalog_preview_queue (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        field TEXT NOT NULL,
        previous_value TEXT NOT NULL,
        next_value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_workspaces (
        workspace_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        repo_root TEXT NOT NULL DEFAULT '',
        trusted INTEGER NOT NULL DEFAULT 0,
        unattended_authorized_at TEXT NOT NULL DEFAULT '',
        unattended_authorization_subject TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(device_id, canonical_path)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_conversations (
        conversation_id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        native_session_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        title_is_custom INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        first_prompt_preview TEXT NOT NULL DEFAULT '',
        last_message_preview TEXT NOT NULL DEFAULT '',
        workspace_id TEXT,
        transcript_locator TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        archived_at TEXT,
        restored_at TEXT,
        permission_state_json TEXT,
        FOREIGN KEY(workspace_id) REFERENCES agent_workspaces(workspace_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_runs (
        run_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        originrouter_session_id TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL DEFAULT '',
        device_name TEXT NOT NULL DEFAULT '',
        runtime TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        permission_profile TEXT NOT NULL DEFAULT '',
        started_by TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        last_turn_at INTEGER NOT NULL DEFAULT 0,
        exited_at TEXT,
        exit_code INTEGER,
        exit_signal TEXT NOT NULL DEFAULT '',
        FOREIGN KEY(conversation_id) REFERENCES agent_conversations(conversation_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_artifacts (
        artifact_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        locator TEXT NOT NULL,
        display_value TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        FOREIGN KEY(conversation_id) REFERENCES agent_conversations(conversation_id),
        UNIQUE(conversation_id, kind, locator)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_launch_receipts (
        launch_id TEXT PRIMARY KEY,
        originrouter_session_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        pid INTEGER,
        accepted INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_agent_conversations_activity
        ON agent_conversations(last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_conversations_native
        ON agent_conversations(agent_type, native_session_id);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_conversation
        ON agent_runs(conversation_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_device
        ON agent_runs(device_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_artifacts_conversation
        ON agent_artifacts(conversation_id, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_catalog_preview_conversation
        ON agent_catalog_preview_queue(conversation_id, sequence);

      CREATE TRIGGER IF NOT EXISTS agent_catalog_queue_new_conversation
      AFTER INSERT ON agent_conversations BEGIN
        INSERT INTO agent_catalog_insert_queue(conversation_id) VALUES (NEW.conversation_id);
      END;

      CREATE TRIGGER IF NOT EXISTS agent_catalog_queue_summary
      AFTER UPDATE OF summary ON agent_conversations
      WHEN OLD.summary IS NOT NEW.summary BEGIN
        INSERT INTO agent_catalog_preview_queue(conversation_id, field, previous_value, next_value)
        VALUES (NEW.conversation_id, 'summary', OLD.summary, NEW.summary);
      END;
      CREATE TRIGGER IF NOT EXISTS agent_catalog_queue_first_prompt
      AFTER UPDATE OF first_prompt_preview ON agent_conversations
      WHEN OLD.first_prompt_preview IS NOT NEW.first_prompt_preview BEGIN
        INSERT INTO agent_catalog_preview_queue(conversation_id, field, previous_value, next_value)
        VALUES (NEW.conversation_id, 'first_prompt_preview', OLD.first_prompt_preview, NEW.first_prompt_preview);
      END;
      CREATE TRIGGER IF NOT EXISTS agent_catalog_queue_last_message
      AFTER UPDATE OF last_message_preview ON agent_conversations
      WHEN OLD.last_message_preview IS NOT NEW.last_message_preview BEGIN
        INSERT INTO agent_catalog_preview_queue(conversation_id, field, previous_value, next_value)
        VALUES (NEW.conversation_id, 'last_message_preview', OLD.last_message_preview, NEW.last_message_preview);
      END;
    `);
    this.db.transaction(() => {
      this.db.exec(`
        DROP TRIGGER IF EXISTS queue_native_display_fallback;
        DROP TRIGGER IF EXISTS reset_native_display_fallback;
        DELETE FROM agent_catalog_preview_queue WHERE field = 'native_display_fallback';
      `);
      const columns = this.db.prepare("PRAGMA table_info(agent_conversation_deletions)").all();
      if (!columns.some((column) => column.name === "next_cloud_attempt")) {
        this.db.exec("ALTER TABLE agent_conversation_deletions ADD COLUMN next_cloud_attempt INTEGER NOT NULL DEFAULT 0");
      }
    }).immediate();
    const conversationColumns = new Set(
      this.db.prepare("PRAGMA table_info(agent_conversations)").all()
        .map((column) => column.name),
    );
    if (!conversationColumns.has("restored_at")) {
      this.db.exec("ALTER TABLE agent_conversations ADD COLUMN restored_at TEXT");
    }
    if (!conversationColumns.has("title_is_custom")) {
      this.db.exec("ALTER TABLE agent_conversations ADD COLUMN title_is_custom INTEGER NOT NULL DEFAULT 0");
    }
    if (!conversationColumns.has("local_title_request")) {
      this.db.exec("ALTER TABLE agent_conversations ADD COLUMN local_title_request TEXT NOT NULL DEFAULT ''");
    }
    for (const field of ["title_revision", "title_sync_pending"]) {
      if (!conversationColumns.has(field)) this.db.exec(`ALTER TABLE agent_conversations ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0`);
    }
    if (!conversationColumns.has("permission_state_json")) {
      this.db.exec("ALTER TABLE agent_conversations ADD COLUMN permission_state_json TEXT");
    }
    const workspaceColumns = new Set(
      this.db.prepare("PRAGMA table_info(agent_workspaces)").all()
        .map((column) => column.name),
    );
    if (!workspaceColumns.has("unattended_authorized_at")) {
      this.db.exec("ALTER TABLE agent_workspaces ADD COLUMN unattended_authorized_at TEXT NOT NULL DEFAULT ''");
    }
    if (!workspaceColumns.has("unattended_authorization_subject")) {
      this.db.exec("ALTER TABLE agent_workspaces ADD COLUMN unattended_authorization_subject TEXT NOT NULL DEFAULT ''");
    }
    const runColumns = new Set(
      this.db.prepare("PRAGMA table_info(agent_runs)").all()
        .map((column) => column.name),
    );
    if (!runColumns.has('native_config')) this.db.exec('ALTER TABLE agent_runs ADD COLUMN native_config INTEGER NOT NULL DEFAULT 0');
    if (!runColumns.has("last_turn_at")) {
      this.db.exec(`
        ALTER TABLE agent_runs ADD COLUMN last_turn_at INTEGER NOT NULL DEFAULT 0;
        UPDATE agent_runs SET last_turn_at = COALESCE(CAST(strftime('%s', started_at) AS INTEGER), 0);
      `);
    }
    if (!runColumns.has("device_name")) {
      // Local history only stored `device_id`, so a directly connected App had
      // no device to show next to the workspace path even though the CLI knows
      // its own name and already reports it to the bridge.
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN device_name TEXT NOT NULL DEFAULT ''");
    }
    this.db.prepare(`
      INSERT INTO catalog_meta(key, value) VALUES ('schema_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(SCHEMA_VERSION));
    this.backfillOsScopeGrants();
    this.repairDuplicateConversations();
    this.ensureProviderConversationIndex();
    repairAgyCatalog(this);
  }

  close() {
    if (this.db?.open) this.db.close();
  }

  getMeta(key) {
    const row = this.db.prepare(
      "SELECT value FROM catalog_meta WHERE key = ?",
    ).get(safeText(key, 191));
    return row?.value ?? null;
  }

  setMeta(key, value) {
    this.db.prepare(`
      INSERT INTO catalog_meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(safeText(key, 191), String(value ?? ""));
  }

  /**
   * One-time backfill of OS protection scope grants from legacy per-workspace
   * unattended authorizations so previously authorized protected trees (e.g.
   * Desktop) do not prompt or show warnings on every subfolder after upgrade.
   */
  backfillOsScopeGrants() {
    const metaKey = "os_scope_grants_backfilled_v1";
    if (this.getMeta(metaKey)) return;
    const tx = this.db.transaction(() => {
      if (this.getMeta(metaKey)) return;
      const rows = this.db.prepare(`
        SELECT device_id, canonical_path, unattended_authorized_at, unattended_authorization_subject
        FROM agent_workspaces
        WHERE unattended_authorized_at <> ''
        ORDER BY unattended_authorized_at DESC
      `).all();
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO agent_os_scope_grants(scope_id, device_id, subject, granted_at)
        VALUES (?, ?, ?, ?)
      `);
      for (const row of rows) {
        const subject = safeText(row.unattended_authorization_subject, 4096);
        if (process.platform === "darwin" && !subject) continue;
        const scopeId = osProtectionScopeForPath(row.canonical_path, {
          execPath: subject || process.execPath,
        });
        if (!scopeId) continue;
        insert.run(
          scopeId,
          safeText(row.device_id, 191),
          subject,
          safeText(row.unattended_authorized_at, 64) || iso(this.now()),
        );
      }
      this.setMeta(metaKey, iso(this.now()));
    });
    tx.immediate();
  }

  // Both direct lists and cloud sync visit this bounded batch. Provider file
  // reads stay outside the write transaction; the compare-and-set protects a
  // concurrent rename, resume, or change of native identity.
  refreshMissingNativeTitles() {
    if (this.titleRefresh) return this.titleRefresh;
    const fullScan = Date.now() >= (this.nextTitleProbeAt || 0);
    if (!fullScan && !this.dirtyTitleRows?.size) return;
    const dirty = this.dirtyTitleRows;
    this.dirtyTitleRows = new Set();
    this.titleRefresh = this._refreshMissingNativeTitles(fullScan ? null : dirty).finally(() => {
      this.titleRefresh = null;
      if (fullScan) this.nextTitleProbeAt = Date.now() + 60_000;
    });
    return this.titleRefresh;
  }

  async _refreshMissingNativeTitles(ids) {
    if (ids) {
      const byId = this.db.prepare(`
        SELECT c.conversation_id, c.native_session_id, c.agent_type, c.transcript_locator,
               c.title, c.first_prompt_preview, w.canonical_path
        FROM agent_conversations c LEFT JOIN agent_workspaces w USING (workspace_id)
        WHERE c.conversation_id = ? AND c.native_session_id <> '' AND c.local_title_request = '' AND c.title_revision = 0 AND c.title_is_custom = 0
          AND c.agent_type IN ('agy','claude','codex') AND is_placeholder_title(c.title, c.agent_type)
      `);
      for (const id of ids) {
        if (!this.db.open) return;
        const row = byId.get(id);
        if (row && row.agent_type !== "codex") this._refreshNativeTitle(row);
      }
      return;
    }
    const rows = this.db.prepare(`
      SELECT c.conversation_id, c.native_session_id, c.agent_type, c.transcript_locator,
             c.title, c.first_prompt_preview, w.canonical_path
      FROM agent_conversations c LEFT JOIN agent_workspaces w USING (workspace_id)
      WHERE c.native_session_id <> '' AND c.local_title_request = '' AND c.title_revision = 0 AND c.title_is_custom = 0
        AND c.agent_type IN ('agy','claude','codex') AND is_placeholder_title(c.title, c.agent_type)
      ORDER BY c.last_activity_at DESC, c.conversation_id DESC LIMIT 100
    `).all();
    for (let index = 0; index < rows.length; index += 1) {
      if (!this.db.open) return;
      this._refreshNativeTitle(rows[index]);
      if ((index + 1) % 16 === 0) await yieldToDaemon();
    }
  }

  _refreshNativeTitle(row) {
    let title = "";
    let preview = "";
    let resolvedLocator = row.transcript_locator || "";
    if (row.agent_type === "agy") {
      ({ title, preview } = readAgyConversationName(row.native_session_id));
    } else if (row.agent_type === "claude") {
      const meta = readClaudeTranscriptMeta(row.transcript_locator, {
        nativeSessionId: row.native_session_id,
        canonicalPath: row.canonical_path,
      });
      title = meta.title || meta.summary;
      preview = meta.firstPrompt;
      if (!resolvedLocator && meta.transcriptPath) resolvedLocator = meta.transcriptPath;
    } else {
      title = readAgentSessionTitle({
        agentType: row.agent_type,
        nativeSessionId: row.native_session_id,
        transcriptPath: row.transcript_locator,
      });
    }
    const foundTitle = !looksLikePlaceholderTitle(title, row.agent_type);
    const previewFilled = !row.first_prompt_preview && Boolean(preview);
    const locatorFilled = !row.transcript_locator && Boolean(resolvedLocator);
    if (!this.db.open || (!foundTitle && !previewFilled && !locatorFilled)) return;
    this.db.transaction(() => {
      const updated = this.db.prepare(`
        UPDATE agent_conversations SET title = ?, first_prompt_preview = ?, transcript_locator = ?
        WHERE conversation_id = ? AND native_session_id = ? AND agent_type = ?
          AND local_title_request = '' AND title_revision = 0 AND title_is_custom = 0 AND title = ? AND first_prompt_preview = ?
      `).run(
        foundTitle ? title : row.title,
        previewFilled ? preview : row.first_prompt_preview,
        locatorFilled ? resolvedLocator : row.transcript_locator,
        row.conversation_id, row.native_session_id, row.agent_type, row.title, row.first_prompt_preview,
      );
      if (updated.changes && (foundTitle || previewFilled)) {
        this.db.prepare("INSERT INTO agent_catalog_insert_queue(conversation_id) VALUES (?)").run(row.conversation_id);
      }
    }).immediate();
  }

  listPendingCatalogInserts(limit = 50) {
    return this.db.prepare(`
      SELECT sequence, conversation_id FROM agent_catalog_insert_queue
      ORDER BY sequence LIMIT ?
    `).all(Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  acknowledgeCatalogInsert(sequence) {
    this.db.prepare("DELETE FROM agent_catalog_insert_queue WHERE sequence = ?").run(sequence);
  }

  listPendingCatalogPreviews(limit = 50, after = 0) {
    return this.db.prepare(`
      SELECT q.sequence, q.conversation_id, q.field, q.previous_value, q.next_value
      FROM agent_catalog_preview_queue q
      WHERE q.sequence > ? AND NOT EXISTS (
        SELECT 1 FROM agent_catalog_preview_queue earlier
        WHERE earlier.conversation_id = q.conversation_id AND earlier.sequence < q.sequence
      )
      ORDER BY q.sequence LIMIT ?
    `).all(Math.max(0, Number(after) || 0), Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  acknowledgeCatalogPreview(sequence) {
    this.db.prepare("DELETE FROM agent_catalog_preview_queue WHERE sequence = ?").run(sequence);
  }

  readCatalogSnapshot(read) {
    return this.db.transaction(read).deferred();
  }

  getLaunchReceipt(launchId) {
    const row = this.db.prepare(`
      SELECT launch_id, originrouter_session_id, conversation_id, run_id,
             agent_type, workspace_id, workspace_path, pid, accepted, created_at
      FROM agent_launch_receipts
      WHERE launch_id = ?
    `).get(safeText(launchId, 96));
    if (!row) return null;
    return {
      launchId: row.launch_id,
      sessionId: row.originrouter_session_id,
      conversationId: row.conversation_id,
      runId: row.run_id,
      agentType: row.agent_type,
      workspaceId: row.workspace_id,
      workspacePath: row.workspace_path,
      pid: row.pid == null ? null : Number(row.pid),
      accepted: Boolean(row.accepted),
      createdAt: row.created_at,
    };
  }

  recordLaunchReceipt(payload = {}) {
    const launchId = safeText(payload.launchId, 96);
    if (!launchId) throw new Error("launchId is required");
    this.db.prepare(`
      INSERT INTO agent_launch_receipts(
        launch_id, originrouter_session_id, conversation_id, run_id,
        agent_type, workspace_id, workspace_path, pid, accepted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(launch_id) DO NOTHING
    `).run(
      launchId,
      safeText(payload.sessionId, 64),
      safeText(payload.conversationId, 96),
      safeText(payload.runId, 96),
      safeText(payload.agentType, 32),
      safeText(payload.workspaceId, 96),
      canonicalPath(payload.workspacePath),
      Number.isFinite(Number(payload.pid)) ? Number(payload.pid) : null,
      payload.accepted === false ? 0 : 1,
      iso(payload.createdAt || this.now()),
    );
    return this.getLaunchReceipt(launchId);
  }

  /// Fill in `device_name` for runs recorded before the column existed.
  ///
  /// Only rows belonging to `deviceId` are touched: this device is the one
  /// whose name we can actually resolve, and stamping it onto a run that
  /// happened on another machine would be worse than leaving it blank. Runs
  /// from other devices keep an empty name until that device reports again.
  backfillDeviceName({ deviceId, deviceName } = {}) {
    const id = safeText(deviceId, 191);
    const name = safeText(deviceName, 191);
    if (!id || !name) return { updated: 0, skipped: true };
    const result = this.db.prepare(`
      UPDATE agent_runs SET device_name = @name
      WHERE device_id = @id AND device_name = ''
    `).run({ id, name });
    return { updated: result.changes || 0, skipped: false };
  }

  migrateLegacySessions(records = []) {
    const marker = this.db.prepare(
      "SELECT value FROM catalog_meta WHERE key = 'legacy_sessions_v1'",
    ).get();
    if (marker) return { migrated: 0, skipped: true };
    let migrated = 0;
    const migrate = this.db.transaction(() => {
      for (const record of Array.isArray(records) ? records : []) {
        const sessionId = safeText(record?.sessionId, 64);
        if (!sessionId || this.isDeletedIdentity({ sessionId })) continue;
        this.upsertSession({
          sessionId,
          conversationId: sessionId,
          runId: sessionId,
          agent: record.agent || record.command || "unknown",
          title: record.title || `${record.agent || record.command || "Agent"} session`,
          deviceId: record.deviceId,
          cwd: record.cwd,
          pid: record.pid,
          runtime: record.runtime,
          startedBy: record.startedBy || "legacy-session-log",
          startedAt: record.startedAt,
          workspaceTrusted: true,
          status: record.status || (record.exitedAt ? "exited" : "stopped"),
          exitedAt: record.exitedAt,
          exitCode: record.code,
          exitSignal: record.signal,
        });
        migrated += 1;
      }
      this.db.prepare(
        "INSERT INTO catalog_meta(key, value) VALUES ('legacy_sessions_v1', ?)",
      ).run(JSON.stringify({ migrated, at: iso(this.now()) }));
    });
    migrate();
    return { migrated, skipped: false };
  }

  // The conversation a provider id names.
  //
  // The provider's own id for a conversation is the one fact that survives
  // every attempt at it. Our own conversation id is minted per launch, so a
  // resumed conversation used to get a row of its own for every attempt at
  // it — and the App's rail showed the same conversation once per attempt.
  //
  // The row that answers is the one that was last active: it is the
  // conversation the reader was last in. A tie goes to the smallest id, so
  // the answer never depends on the order the rows happen to come back in —
  // the index on `(agent_type, native_session_id)` has no order of its own.
  //
  // The server and the fold in `sql/054` pick the same row with the same
  // rule. If the three ever disagreed, the device would report the
  // conversation the fold had just removed, and the duplicate would be back.
  conversationIdForNativeSession(agentType, nativeSessionId) {
    const agent = safeText(agentType, 32);
    const native = safeText(nativeSessionId, 191);
    if (!agent || !native) return "";
    const row = this.db.prepare(`
      SELECT conversation_id FROM agent_conversations
      WHERE agent_type = ? AND native_session_id = ?
      ORDER BY last_activity_at DESC, conversation_id ASC
      LIMIT 1
    `).get(agent, native);
    return row?.conversation_id || "";
  }

  // Every row that names the same provider conversation is the same
  // conversation.
  //
  // The survivor is the row that was last active; the others are folded into
  // it. Their runs move across, their artifacts move with them, and their
  // fields are merged: a name somebody chose is never lost to an automatic
  // one, a placeholder never displaces a real name, and the conversation
  // keeps the oldest start and the latest activity.
  //
  // The tie-break is the smallest id, the same rule the server and the fold
  // in `sql/054` use. The three have to agree: the device reports the
  // survivor's conversation id to the server, and a different row would
  // undo the fold.
  //
  // Returns the survivor, or nothing when the conversation is not here.
  mergeConversationsForNativeSession(agentType, nativeSessionId) {
    const agent = safeText(agentType, 32);
    const native = safeText(nativeSessionId, 191);
    if (!agent || !native) return null;
    const rows = this.db.prepare(`
      SELECT * FROM agent_conversations
      WHERE agent_type = ? AND native_session_id = ?
      ORDER BY last_activity_at DESC, conversation_id ASC
    `).all(agent, native);
    if (!rows.length) return null;
    const survivor = rows[0];
    if (rows.length === 1) return survivor;
    const merge = this.db.transaction(() => {
      for (const loser of rows.slice(1)) {
        this._foldConversationInto(survivor, loser);
      }
    });
    merge();
    return this.db.prepare(
      "SELECT * FROM agent_conversations WHERE conversation_id = ?",
    ).get(survivor.conversation_id);
  }

  // Fold one conversation row into another.
  //
  // The survivor is read back from the table rather than taken from the
  // caller: the fold runs once per loser, and the row the caller holds is the
  // one from before the first fold. Judging every loser against that stale
  // copy lost a name — a real name that one loser contributed was wiped by
  // the next loser, whose placeholder was read against the stale copy as
  // "nothing better than what the survivor had".
  _foldConversationInto(survivor, loser) {
    const survivorId = survivor.conversation_id;
    const loserId = loser.conversation_id;
    const held = this.db.prepare(
      "SELECT * FROM agent_conversations WHERE conversation_id = ?",
    ).get(survivorId) || survivor;
    // The runs and the artifacts belong to the conversation, not to the row
    // that happened to write them down.
    this.db.prepare("UPDATE agent_runs SET conversation_id = ? WHERE conversation_id = ?")
      .run(survivorId, loserId);
    this.db.prepare("UPDATE agent_launch_receipts SET conversation_id = ? WHERE conversation_id = ?")
      .run(survivorId, loserId);
    this.db.prepare("UPDATE agent_catalog_insert_queue SET conversation_id = ? WHERE conversation_id = ?")
      .run(survivorId, loserId);
    this.db.prepare("UPDATE agent_catalog_preview_queue SET conversation_id = ? WHERE conversation_id = ?")
      .run(survivorId, loserId);
    // The artifacts move with the conversation, and they are moved rather
    // than copied: the artifact id is the primary key, so copying a row
    // while the original is still on the table is a constraint violation —
    // and the fold is the one place that cannot afford to fail, because it
    // is what keeps one conversation in one row.
    //
    // A survivor that already holds the same artifact — the same kind of
    // thing at the same place — keeps its own row and takes the earlier
    // sighting and the later sighting of the two.
    for (const artifact of this.db.prepare(
      "SELECT * FROM agent_artifacts WHERE conversation_id = ?",
    ).all(loserId)) {
      const twin = this.db.prepare(`
        SELECT artifact_id FROM agent_artifacts
        WHERE conversation_id = ? AND kind = ? AND locator = ?
      `).get(survivorId, artifact.kind, artifact.locator);
      if (twin) {
        this.db.prepare(`
          UPDATE agent_artifacts SET
            display_value = ?,
            first_seen_at = MIN(first_seen_at, ?),
            last_seen_at = MAX(last_seen_at, ?)
          WHERE artifact_id = ?
        `).run(
          artifact.display_value, artifact.first_seen_at, artifact.last_seen_at,
          twin.artifact_id,
        );
        this.db.prepare("DELETE FROM agent_artifacts WHERE artifact_id = ?")
          .run(artifact.artifact_id);
        continue;
      }
      this.db.prepare(
        "UPDATE agent_artifacts SET conversation_id = ? WHERE artifact_id = ?",
      ).run(survivorId, artifact.artifact_id);
    }
    // The name. A name somebody chose is never lost; a placeholder never
    // displaces a real name; between two real names the newer row wins,
    // because that is the conversation the reader was last in.
    const survivorCustom = Boolean(held.title_is_custom);
    const loserCustom = Boolean(loser.title_is_custom);
    const survivorIsPlaceholder = looksLikePlaceholderTitle(held.title, held.agent_type);
    const loserIsPlaceholder = looksLikePlaceholderTitle(loser.title, loser.agent_type);
    let title = held.title || loser.title;
    let titleIsCustom = survivorCustom;
    if (loserCustom && !survivorCustom) {
      title = loser.title;
      titleIsCustom = true;
    } else if (!survivorCustom && survivorIsPlaceholder && !loserIsPlaceholder) {
      title = loser.title;
    }
    const synced = (loser.title_revision || 0) > (held.title_revision || 0) ? loser : held;
    const outstanding = held.local_title_request || loser.local_title_request || "";
    if (synced.title_revision || outstanding) {
      title = outstanding || synced.title;
      titleIsCustom = Boolean(outstanding || synced.title_is_custom);
    }
    this.db.prepare(`
      UPDATE agent_conversations SET
        title = ?, title_is_custom = ?, title_revision = ?, title_sync_pending = ?, local_title_request = ?,
        summary = CASE WHEN summary = '' THEN ? ELSE summary END,
        first_prompt_preview = CASE WHEN first_prompt_preview = '' THEN ? ELSE first_prompt_preview END,
        last_message_preview = CASE WHEN last_message_preview = '' THEN ? ELSE last_message_preview END,
        workspace_id = COALESCE(workspace_id, ?),
        transcript_locator = CASE WHEN transcript_locator = '' THEN ? ELSE transcript_locator END,
        permission_state_json = COALESCE(permission_state_json, ?),
        created_at = MIN(created_at, ?),
        last_activity_at = MAX(last_activity_at, ?),
        archived_at = COALESCE(archived_at, ?)
      WHERE conversation_id = ?
    `).run(
      title, titleIsCustom ? 1 : 0, synced.title_revision || 0, synced.title_sync_pending || 0, outstanding,
      loser.summary, loser.first_prompt_preview, loser.last_message_preview,
      loser.workspace_id, loser.transcript_locator, loser.permission_state_json,
      loser.created_at, loser.last_activity_at, loser.archived_at,
      survivorId,
    );
    this.db.prepare("DELETE FROM agent_conversations WHERE conversation_id = ?").run(loserId);
  }

  foldVacatedConversation(sourceId, ownerId) {
    const source = this.db.prepare(`
      SELECT * FROM agent_conversations c
      WHERE conversation_id = ? AND native_session_id = ''
        AND NOT EXISTS (SELECT 1 FROM agent_runs WHERE conversation_id = c.conversation_id)
    `).get(sourceId);
    if (source) this._foldConversationInto({ conversation_id: ownerId }, source);
  }

  // The rows written before the provider's id was used to identify a
  // conversation: one row per attempt at the same conversation. They are one
  // conversation, and the repair folds them into one row.
  //
  // It runs once. The marker in `catalog_meta` says it has been done, so the
  // catalog does not pay for it again.
  //
  // The marker must not lie. A fold that fails leaves the duplicates exactly
  // where they were, and a marker that says "done" would keep them there for
  // good — the one failure nobody is told about is the one that cannot be
  // repaired later. So a group that fails is reported, the marker is written
  // only when every group folded, and a catalog that could not finish tries
  // again the next time it opens.
  repairDuplicateConversations() {
    const markerKey = "conversation_native_merge_v2";
    const marker = this.db.prepare(
      "SELECT value FROM catalog_meta WHERE key = ?",
    ).get(markerKey);
    if (marker) return { merged: 0, skipped: true };
    let merged = 0;
    const failures = [];
    const groups = this.db.prepare(`
      SELECT agent_type, native_session_id FROM agent_conversations
      WHERE native_session_id <> ''
      GROUP BY agent_type, native_session_id
      HAVING COUNT(*) > 1
    `).all();
    for (const group of groups) {
      try {
        const survivor = this.mergeConversationsForNativeSession(
          group.agent_type, group.native_session_id,
        );
        if (survivor) merged += 1;
      } catch (error) {
        failures.push(
          `${group.agent_type}:${group.native_session_id}: ${error?.message || error}`,
        );
      }
    }
    if (failures.length) {
      // No marker: the next open tries again.
      console.error(
        `[agent-catalog] the duplicate repair did not finish `
        + `(${failures.length} of ${groups.length}): ${failures.join("; ")}`,
      );
      return { merged, failed: failures.length, skipped: false };
    }
    this.setMeta(markerKey, JSON.stringify({ merged, at: iso(this.now()) }));
    // The first version of this marker was written even when the fold had
    // failed, so it said "done" over rows that were still there. It goes
    // now that the truth is on record.
    this.db.prepare(
      "DELETE FROM catalog_meta WHERE key = 'conversation_native_merge_v1'",
    ).run();
    return { merged, failed: 0, skipped: false };
  }

  // The database's own word for the rule the code keeps: one provider
  // conversation is one row.
  //
  // The index cannot be made while two rows hold the same provider
  // conversation, so the fold runs first — the same fold the repair does.
  // A fold that fails is reported and the index is left for the next open:
  // a rule the database cannot state yet is not a reason to stop working.
  //
  // The index is partial. A row with no provider id is not part of the
  // rule — a conversation the provider has not named yet is its own
  // conversation — and a partial index is what says so: SQLite compares no
  // two rows that are not in it.
  ensureProviderConversationIndex() {
    // The rule is already in the database. There is nothing left to do, and
    // nothing left that can break: the index is what says a second row for
    // one provider conversation cannot be written at all.
    const existing = this.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name = 'idx_agent_conversations_provider'
    `).get();
    if (existing) return true;
    const groups = this.db.prepare(`
      SELECT agent_type, native_session_id FROM agent_conversations
      WHERE native_session_id <> ''
      GROUP BY agent_type, native_session_id
      HAVING COUNT(*) > 1
    `).all();
    const failures = [];
    for (const group of groups) {
      try {
        this.mergeConversationsForNativeSession(
          group.agent_type, group.native_session_id,
        );
      } catch (error) {
        failures.push(
          `${group.agent_type}:${group.native_session_id}: ${error?.message || error}`,
        );
      }
    }
    if (failures.length) {
      console.error(
        `[agent-catalog] the provider index was not made `
        + `(${failures.length} of ${groups.length}): ${failures.join("; ")}`,
      );
      return false;
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_conversations_provider
        ON agent_conversations(agent_type, native_session_id)
        WHERE native_session_id <> ''
    `);
    return true;
  }

  upsertSession(payload = {}) {
    return this.db.transaction(() => this._upsertSession(payload)).immediate();
  }

  isDeletedIdentity({ conversationId, sessionId, agent, nativeSessionId } = {}) {
    const query = this.db.prepare(`SELECT 1 FROM agent_conversation_deletion_aliases
      WHERE kind = ? AND identifier = ?`);
    return Boolean((conversationId && query.get("conversation", conversationId))
      || (sessionId && query.get("session", sessionId))
      || (agent && nativeSessionId && query.get(`native:${agent.toLowerCase()}`, nativeSessionId)));
  }

  requireUndeletedIdentity(identity) {
    if (this.isDeletedIdentity(identity)) {
      throw Object.assign(new Error("Agent conversation was deleted"), { code: "agent_conversation_deleted" });
    }
  }

  _upsertSession(payload) {
    const sessionId = safeText(payload.sessionId || payload.originrouterSessionId, 64);
    if (!sessionId) throw new Error("sessionId is required");
    const existingRun = this.db.prepare(
      `SELECT r.run_id, r.conversation_id, r.started_by, c.agent_type, c.native_session_id
       FROM agent_runs r JOIN agent_conversations c USING (conversation_id)
       WHERE r.originrouter_session_id = ?`,
    ).get(sessionId);
    const agent = safeText(payload.agent || payload.agentType, 32) || "unknown";
    // A conversation is identified by the provider's own id for it, and a
    // run is one attempt at that conversation. Resuming a conversation is
    // therefore a second run of the first one — not a second conversation.
    //
    // Without this lookup every resume minted a new conversation row, so the
    // same conversation appeared in the App's rail once per attempt. The
    // index on `(agent_type, native_session_id)` has been here all along;
    // nothing ever asked the question it was built for.
    const nativeSessionId = safeText(payload.nativeSessionId, 191);
    if (existingRun?.agent_type === "agy" && existingRun.native_session_id
        && nativeSessionId && nativeSessionId !== existingRun.native_session_id) {
      // A native switch starts a new run. A late snapshot of the old run cannot rebind it.
      return this.getConversation(existingRun.conversation_id);
    }
    // The label this attempt was launched under. It is the label of the
    // attempt, not the identity of the conversation.
    const sourceLabel = safeText(payload.conversationId || existingRun?.conversation_id || sessionId, 96);
    const requestedConversationId = !nativeSessionId && existingRun?.native_session_id
      ? existingRun.conversation_id : sourceLabel;
    // The row the label names, when it is here.
    const labelled = this.db.prepare(
      "SELECT conversation_id, agent_type, native_session_id FROM agent_conversations WHERE conversation_id = ?",
    ).get(requestedConversationId);
    // The agent the conversation is under: what the report says, or what the
    // row already has when the report says nothing. The provider's id is
    // scoped to an agent, so the row that holds the conversation is the one
    // under this agent — and the unique index over (agent, provider id) is
    // what says that in the database.
    const effectiveAgent = agent !== "unknown"
      ? agent
      : (labelled?.agent_type || "unknown");
    // The provider's id the conversation will hold: the report's own, or the
    // one the row already holds when the report does not say. A report that
    // says nothing about the provider's id does not unbind the conversation
    // from it.
    const effectiveNative = nativeSessionId || labelled?.native_session_id || "";
    this.requireUndeletedIdentity({ conversationId: requestedConversationId, sessionId,
      agent: effectiveAgent, nativeSessionId: effectiveNative });
    // The conversation that already holds this provider conversation, with
    // the rows that named it folded into one.
    const owner = effectiveNative
      ? this.mergeConversationsForNativeSession(effectiveAgent, effectiveNative)
      : null;
    const ownerId = owner?.conversation_id || "";
    // The provider's id decides which conversation this is — so the row that
    // already holds it is the row to write to.
    //
    // The label is the row to write to only when no row holds the provider's
    // id yet: then the label is the conversation's own row, and it takes the
    // id. A label whose row names a *different* provider conversation is not
    // that conversation either — the provider's id belongs to the row that
    // holds it under this agent, and the database refuses a second row for
    // one conversation.
    const conflictingLabel = nativeSessionId && labelled?.native_session_id && labelled.native_session_id !== nativeSessionId;
    const conversationId = ownerId || (conflictingLabel
      ? stableId("conversation", effectiveAgent, nativeSessionId) : requestedConversationId);
    const requestedRunId = safeText(payload.runId || existingRun?.run_id || sessionId, 96);
    // Runtime re-registration must not erase ownership recorded by the
    // collaboration supervisor. Persist it in the existing provenance field.
    const collaborationWorker = isCollaborationSessionPayload({
      ...payload, sessionId, runId: requestedRunId,
    }) || isCollaborationSessionPayload(existingRun || {});
    const startedBy = collaborationWorker
      ? (payload.startedBy === "collaboration-remote" || existingRun?.started_by === "collaboration-remote"
        ? "collaboration-remote" : "collaboration-runtime")
      : safeText(payload.startedBy, 64);
    const requestedRunOwner = this.db.prepare(
      "SELECT originrouter_session_id FROM agent_runs WHERE run_id = ?",
    ).get(requestedRunId);
    const runId = requestedRunOwner
      && requestedRunOwner.originrouter_session_id !== sessionId
      ? stableId("agent_run", requestedRunId, sessionId)
      : requestedRunId;
    const requestedTitle = safeText(payload.title, 256);
    const title = payload.titleIsCustom === true || !looksLikePlaceholderTitle(requestedTitle, agent) ? requestedTitle : "";
    // Whether this title is one of our own placeholders. A placeholder is a
    // title we wrote, not one anybody chose — and it must be marked as such,
    // or it latches as a custom title and can never be replaced by the title
    // the agent actually produced.
    //
    // "Claude Code" used to land here as a *custom* title: the agent's own
    // name in the title slot, which no rule recognised as a placeholder. Once
    // latched, the conversation could never show anything else.
    const preserveOwnerTitle = owner?.title_is_custom && sourceLabel !== ownerId;
    const titleIsCustom = !preserveOwnerTitle && (payload.titleIsCustom === true
      || (payload.titleIsCustom !== false
        && requestedTitle !== ""
        && !looksLikePlaceholderTitle(requestedTitle, agent)));
    const deviceId = safeText(payload.deviceId, 191);
    const cwd = canonicalPath(payload.cwd);
    const workspaceId = cwd
      ? safeText(payload.workspaceId, 96) || stableId("workspace", deviceId, cwd)
      : null;
    const startedAt = iso(payload.startedAt || this.now());
    const activityAt = iso(payload.lastActivityAt || payload.updatedAt || startedAt);
    const status = normalizeStatus(payload.status, "running");

    if (workspaceId) {
      const repoRoot = repositoryRoot(cwd);
      this.db.prepare(`
        INSERT INTO agent_workspaces(
          workspace_id, device_id, display_name, canonical_path, repo_root,
          trusted, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET
          device_id = excluded.device_id,
          display_name = excluded.display_name,
          canonical_path = excluded.canonical_path,
          repo_root = excluded.repo_root,
          trusted = MAX(agent_workspaces.trusted, excluded.trusted),
          updated_at = excluded.updated_at
      `).run(
        workspaceId,
        deviceId,
        safeText(payload.workspaceName, 191) || basename(cwd) || cwd,
        cwd,
        repoRoot,
        payload.workspaceTrusted === true ? 1 : 0,
        startedAt,
        activityAt,
      );
    }

    this.db.prepare(`
      INSERT INTO agent_conversations(
        conversation_id, agent_type, native_session_id, title, title_is_custom, summary,
        first_prompt_preview, last_message_preview, workspace_id,
        transcript_locator, created_at, last_activity_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        agent_type = CASE WHEN excluded.agent_type <> 'unknown' THEN excluded.agent_type ELSE agent_conversations.agent_type END,
        native_session_id = CASE WHEN excluded.native_session_id <> '' THEN excluded.native_session_id ELSE agent_conversations.native_session_id END,
        title = CASE
          WHEN agent_conversations.title_revision > 0 OR agent_conversations.local_title_request <> '' THEN agent_conversations.title
          WHEN excluded.title_is_custom = 1 THEN excluded.title
          WHEN agent_conversations.title_is_custom = 1 THEN agent_conversations.title
          -- A placeholder never displaces a real title. This is the rule
          -- that lets a conversation recover: the placeholder written at
          -- launch gives way to the title the agent produced.
          --
          -- Both sides are judged by the title itself rather than by a
          -- stored flag, so a row written before this rule existed is
          -- judged correctly the first time it is written again.
          WHEN is_placeholder_title(excluded.title, excluded.agent_type)
            AND NOT is_placeholder_title(agent_conversations.title, agent_conversations.agent_type)
            THEN agent_conversations.title
          WHEN excluded.title = '' AND is_placeholder_title(agent_conversations.title, agent_conversations.agent_type) THEN ''
          WHEN excluded.title <> '' THEN excluded.title
          ELSE agent_conversations.title
        END,
        title_is_custom = CASE WHEN agent_conversations.title_revision > 0 OR agent_conversations.local_title_request <> '' THEN agent_conversations.title_is_custom
          ELSE MAX(agent_conversations.title_is_custom, excluded.title_is_custom) END,
        summary = CASE WHEN excluded.summary <> '' THEN excluded.summary ELSE agent_conversations.summary END,
        first_prompt_preview = CASE WHEN excluded.agent_type = 'agy' AND agent_conversations.first_prompt_preview <> ''
          THEN agent_conversations.first_prompt_preview WHEN excluded.first_prompt_preview <> '' THEN excluded.first_prompt_preview ELSE agent_conversations.first_prompt_preview END,
        last_message_preview = CASE WHEN excluded.last_message_preview <> '' THEN excluded.last_message_preview ELSE agent_conversations.last_message_preview END,
        workspace_id = COALESCE(excluded.workspace_id, agent_conversations.workspace_id),
        transcript_locator = CASE WHEN excluded.transcript_locator <> '' THEN excluded.transcript_locator ELSE agent_conversations.transcript_locator END,
        last_activity_at = MAX(agent_conversations.last_activity_at, excluded.last_activity_at),
        archived_at = COALESCE(excluded.archived_at, agent_conversations.archived_at)
    `).run(
      conversationId,
      agent,
      safeText(payload.nativeSessionId, 191),
      title,
      titleIsCustom ? 1 : 0,
      safeText(payload.summary, 4096),
      safeText(payload.firstPromptPreview, 1024),
      safeText(payload.lastMessagePreview, 1024),
      workspaceId,
      canonicalPath(payload.transcriptPath || payload.transcriptLocator),
      startedAt,
      activityAt,
      payload.archivedAt ? iso(payload.archivedAt) : null,
    );

    this.db.prepare(`
      INSERT INTO agent_runs(
        run_id, conversation_id, originrouter_session_id, device_id, device_name,
        runtime, provider, model, permission_profile, started_by, pid, status,
        started_at, exited_at, exit_code, exit_signal, native_config, last_turn_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(originrouter_session_id) DO UPDATE SET
        conversation_id = excluded.conversation_id,
        device_id = CASE WHEN excluded.device_id <> '' THEN excluded.device_id ELSE agent_runs.device_id END,
        device_name = CASE WHEN excluded.device_name <> '' THEN excluded.device_name ELSE agent_runs.device_name END,
        runtime = CASE WHEN excluded.runtime <> '' THEN excluded.runtime ELSE agent_runs.runtime END,
        native_config = MAX(agent_runs.native_config, excluded.native_config),
        provider = CASE WHEN excluded.provider <> '' THEN excluded.provider ELSE agent_runs.provider END,
        model = CASE WHEN excluded.model <> '' THEN excluded.model ELSE agent_runs.model END,
        permission_profile = CASE WHEN excluded.permission_profile <> '' THEN excluded.permission_profile ELSE agent_runs.permission_profile END,
        started_by = CASE WHEN excluded.started_by <> '' THEN excluded.started_by ELSE agent_runs.started_by END,
        pid = COALESCE(excluded.pid, agent_runs.pid),
        status = excluded.status,
        last_turn_at = MAX(agent_runs.last_turn_at, excluded.last_turn_at),
        exited_at = COALESCE(excluded.exited_at, agent_runs.exited_at),
        exit_code = COALESCE(excluded.exit_code, agent_runs.exit_code),
        exit_signal = CASE WHEN excluded.exit_signal <> '' THEN excluded.exit_signal ELSE agent_runs.exit_signal END
    `).run(
      runId,
      conversationId,
      sessionId,
      deviceId,
      safeText(payload.deviceName, 191),
      safeText(payload.runtime, 64),
      safeText(payload.provider, 191),
      safeText(payload.model, 191),
      safeText(payload.permissionProfile || payload.autonomyProfile, 64),
      startedBy,
      Number.isFinite(Number(payload.pid)) ? Number(payload.pid) : null,
      status,
      startedAt,
      payload.exitedAt ? iso(payload.exitedAt) : null,
      Number.isFinite(Number(payload.exitCode)) ? Number(payload.exitCode) : null,
      safeText(payload.exitSignal, 32),
      payload.nativeConfig === true || agent === 'agy' ? 1 : 0,
      epochSeconds(payload.lastTurnAt) || epochSeconds(startedAt),
    );
    if (effectiveAgent === 'agy' && effectiveNative && existingRun && !existingRun.native_session_id) {
      this.db.prepare("INSERT INTO agent_catalog_insert_queue(conversation_id) VALUES (?)").run(conversationId);
    }
    // Only a provisional row vacated by this run can contribute its history.
    // A supplied label alone is insufficient evidence to move another row.
    if (existingRun && existingRun.conversation_id !== conversationId) {
      this.db.prepare("UPDATE agent_launch_receipts SET conversation_id = ? WHERE originrouter_session_id = ?")
        .run(conversationId, sessionId);
      if (effectiveNative && !existingRun.native_session_id) {
        this.foldVacatedConversation(existingRun.conversation_id, conversationId);
      }
    }
    return this.getConversation(conversationId);
  }

  updateSession(sessionId, payload = {}) {
    return this.db.transaction(() => this._updateSession(sessionId, payload)).immediate();
  }

  _updateSession(sessionId, payload) {
    const current = this.db.prepare(`
      SELECT r.*, c.agent_type, c.title, c.title_is_custom, c.workspace_id,
             w.canonical_path AS cwd
      FROM agent_runs r
      JOIN agent_conversations c ON c.conversation_id = r.conversation_id
      LEFT JOIN agent_workspaces w ON w.workspace_id = c.workspace_id
      WHERE r.originrouter_session_id = ?
    `).get(safeText(sessionId, 64));
    return this._upsertSession({
      sessionId,
      conversationId: payload.conversationId || current?.conversation_id,
      runId: current?.run_id,
      agent: current?.agent_type,
      // The title a runtime reports is the one it just learned — the agent's
      // own title, once it has one. Without this the update would keep
      // re-asserting the stored title and the conversation would never move
      // off the placeholder it was launched with.
      title: payload.title !== undefined
        ? safeText(payload.title, 256)
        : current?.title,
      // A title is custom only when somebody chose it. The stored flag
      // carries that across updates; the caller can override it.
      titleIsCustom: payload.titleIsCustom !== undefined
        ? payload.titleIsCustom === true
        : payload.title !== undefined ? false : Boolean(current?.title_is_custom),
      cwd: payload.cwd || current?.cwd,
      deviceId: payload.deviceId || current?.device_id,
      deviceName: payload.deviceName || current?.device_name,
      runtime: payload.runtime || current?.runtime,
      provider: payload.provider || current?.provider,
      model: payload.model || current?.model,
      permissionProfile: payload.permissionProfile || current?.permission_profile,
      startedBy: payload.startedBy || current?.started_by,
      startedAt: current?.started_at,
      pid: payload.pid ?? current?.pid,
      status: payload.status || current?.status,
      nativeSessionId: payload.nativeSessionId,
      transcriptPath: payload.transcriptPath,
      summary: payload.summary,
      firstPromptPreview: payload.firstPromptPreview,
      lastMessagePreview: payload.lastMessagePreview,
      lastActivityAt: payload.lastActivityAt || this.now(),
      exitedAt: payload.exitedAt,
      exitCode: payload.exitCode,
      exitSignal: payload.exitSignal,
    });
  }

  finishSession(sessionId, payload = {}) {
    const id = safeText(sessionId, 64);
    const endedAt = iso(payload.exitedAt || this.now());
    this.db.prepare(`
      UPDATE agent_runs SET
        status = ?, exited_at = ?, exit_code = COALESCE(?, exit_code),
        exit_signal = CASE WHEN ? <> '' THEN ? ELSE exit_signal END
      WHERE originrouter_session_id = ?
    `).run(
      normalizeStatus(payload.status, "stopped"),
      endedAt,
      Number.isFinite(Number(payload.exitCode)) ? Number(payload.exitCode) : null,
      safeText(payload.exitSignal, 32),
      safeText(payload.exitSignal, 32),
      id,
    );
    // A conversation's activity stamp is a high-water mark: the catalog orders
    // its list by it. A late duplicate finish for an older run used to move it
    // backwards, which reordered the list and dragged the card's `status` onto
    // the finished run that the picker then selected. Idle auto-stops pass
    // `preserveActivityAt: true` so stopping a dormant session does not bump
    // it back to the top of the list or push back auto-deletion.
    if (payload.preserveActivityAt !== true) {
      this.db.prepare(`
        UPDATE agent_conversations SET last_activity_at = MAX(last_activity_at, ?)
        WHERE conversation_id = (
          SELECT conversation_id FROM agent_runs WHERE originrouter_session_id = ?
        )
      `).run(endedAt, id);
    }
  }

  ensureSessionForPermissionState(metadata) {
    const existing = this.db.prepare(`
      SELECT r.conversation_id, c.native_session_id FROM agent_runs r
      JOIN agent_conversations c USING (conversation_id) WHERE originrouter_session_id = ?
    `).get(safeText(metadata.sessionId, 64));
    if (!existing) return this.upsertSession(metadata).conversation_id;
    if (metadata.nativeSessionId && metadata.nativeSessionId !== existing.native_session_id) {
      return this.updateSession(metadata.sessionId, {
        nativeSessionId: metadata.nativeSessionId, conversationId: metadata.conversationId,
      }).conversation_id;
    }
    if (!existing.native_session_id && metadata.conversationId && existing.conversation_id !== metadata.conversationId) {
      return this.updateSession(metadata.sessionId, { conversationId: metadata.conversationId }).conversation_id;
    }
    return existing.conversation_id;
  }

  getConversationPermissionState(conversationId) {
    const row = this.db.prepare("SELECT permission_state_json FROM agent_conversations WHERE conversation_id = ?")
      .get(safeText(conversationId, 96));
    return row?.permission_state_json ? JSON.parse(row.permission_state_json) : null;
  }

  saveConversationPermissionState(sessionId, state) {
    if (!state?.profile || !Number.isSafeInteger(state.revision) || state.revision <= 0) return false;
    return this.db.transaction(() => {
      const run = this.db.prepare("SELECT conversation_id FROM agent_runs WHERE originrouter_session_id = ?")
        .get(safeText(sessionId, 64));
      if (!run) return false;
      const current = this.getConversationPermissionState(run.conversation_id);
      if (current && current.revision >= state.revision) return false;
      this.db.prepare("UPDATE agent_conversations SET permission_state_json = ? WHERE conversation_id = ?")
        .run(JSON.stringify(state), run.conversation_id);
      this.db.prepare("UPDATE agent_runs SET permission_profile = ? WHERE originrouter_session_id = ?")
        .run(state.profile, sessionId);
      return true;
    })();
  }

  recordEvent(sessionId, event = {}) {
    return this.db.transaction(() => this._recordEvent(sessionId, event)).immediate();
  }

  _recordEvent(sessionId, event) {
    const run = this.db.prepare(
      "SELECT conversation_id FROM agent_runs WHERE originrouter_session_id = ?",
    ).get(safeText(sessionId, 64));
    if (!run) return false;
    let conversationId = run.conversation_id;
    const timestamp = event.createdAt;
    const createdAt = iso(typeof timestamp === "number" && timestamp > 0 && timestamp < 1e11
      ? timestamp * 1000 : timestamp || this.now());
    const lastTurnAt = agentUserTurnAt({ ...event, createdAt });
    if (lastTurnAt) {
      this.db.prepare(`
        UPDATE agent_runs SET last_turn_at = MAX(last_turn_at, ?)
        WHERE originrouter_session_id = ?
      `).run(lastTurnAt, safeText(sessionId, 64));
    }
    const rawType = safeText(event.type || event.eventType, 96);
    const type = rawType === "agent.task.completed"
      ? "agent.task.complete"
      : rawType;
    let text = eventText(event);
    const updates = [];
    const values = [];
    if (type === "user.text" && text) {
      const cleanedPrompt = sanitizeFirstPromptPreview(text, 1024);
      if (cleanedPrompt) {
        updates.push("first_prompt_preview = CASE WHEN first_prompt_preview = '' THEN ? ELSE first_prompt_preview END");
        values.push(cleanedPrompt);
      }
      updates.push("last_message_preview = ?");
      values.push(text.slice(0, 1024));
    } else if (type === "agent.text" && text) {
      updates.push("last_message_preview = ?");
      values.push(text.slice(0, 1024));
    } else if (["agent.task.started", "agent.task.complete"].includes(type)) {
      if (
        type === "agent.task.complete"
        && (!text || /^(?:complete|completed|done|success)$/i.test(text))
      ) {
        const current = this.db.prepare(
          "SELECT last_message_preview FROM agent_conversations WHERE conversation_id = ?",
        ).get(conversationId);
        text = safeText(current?.last_message_preview, 4096);
      }
      if (text) {
        updates.push("summary = ?");
        values.push(text.slice(0, 4096));
      }
    }
    if (type === "agent.session_id" && event.sessionId) {
      conversationId = this.updateSession(sessionId, { nativeSessionId: event.sessionId }).conversation_id;
    }
    if (type === "agent.session.start" && event.transcriptPath) {
      updates.push("transcript_locator = ?");
      values.push(canonicalPath(event.transcriptPath));
    }
    if (["user.text", "agent.task.complete", "agent.session_id"].includes(type)) {
      (this.dirtyTitleRows ??= new Set()).add(conversationId);
    }
    if (isSessionActivityEvent(event)) {
      updates.push("last_activity_at = MAX(last_activity_at, ?)");
      values.push(createdAt);
    }
    if (updates.length > 0) {
      values.push(conversationId);
      this.db.prepare(
        `UPDATE agent_conversations SET ${updates.join(", ")} WHERE conversation_id = ?`,
      ).run(...values);
    }

    const workspace = this.db.prepare(`
      SELECT w.canonical_path FROM agent_conversations c
      LEFT JOIN agent_workspaces w ON w.workspace_id = c.workspace_id
      WHERE c.conversation_id = ?
    `).get(conversationId);
    const paths = collectArtifactPaths(event.input || event.payload || event.detail || {});
    const upsertArtifact = this.db.prepare(`
      INSERT INTO agent_artifacts(
        artifact_id, conversation_id, kind, locator, display_value,
        first_seen_at, last_seen_at
      ) VALUES (?, ?, 'file', ?, ?, ?, ?)
      ON CONFLICT(conversation_id, kind, locator) DO UPDATE SET
        display_value = excluded.display_value,
        last_seen_at = excluded.last_seen_at
    `);
    for (const candidate of new Set(paths)) {
      const locator = (isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate))
        ? canonicalPath(candidate)
        : canonicalPath(join(workspace?.canonical_path || process.cwd(), candidate));
      if (!locator) continue;
      upsertArtifact.run(
        `artifact_${randomUUID()}`,
        conversationId,
        locator,
        candidate,
        createdAt,
        createdAt,
      );
    }
    return true;
  }

  listConversations({ search = "", conversationId = "", agent = "", deviceId = "", workspaceId = "", status = "", limit = DEFAULT_LIMIT, offset = 0, includeArchived = false, includeCollaboration = true, includeProvisional = false } = {}) {
    const clauses = [];
    if (!includeProvisional) clauses.push(CONFIRMED_HISTORY_SQL);
    const params = {};
    if (!includeArchived) clauses.push("c.archived_at IS NULL");
    if (safeText(conversationId, 96)) {
      clauses.push("c.conversation_id = @conversationId");
      params.conversationId = safeText(conversationId, 96);
    }
    if (!includeCollaboration) {
      clauses.push("COALESCE(r.started_by, '') NOT IN ('collaboration-runtime', 'collaboration-remote')");
      clauses.push("substr(COALESCE(r.run_id, ''), 1, 4) <> 'acr_'");
      clauses.push("substr(COALESCE(r.originrouter_session_id, ''), 1, 7) <> 'collab-'");
    }
    if (safeText(agent, 32)) {
      clauses.push("c.agent_type = @agent");
      params.agent = safeText(agent, 32);
    }
    if (safeText(deviceId, 191)) {
      clauses.push("r.device_id = @deviceId");
      params.deviceId = safeText(deviceId, 191);
    }
    if (safeText(workspaceId, 96)) {
      clauses.push("c.workspace_id = @workspaceId");
      params.workspaceId = safeText(workspaceId, 96);
    }
    if (safeText(status, 32)) {
      clauses.push("r.status = @status");
      params.status = safeText(status, 32);
    }
    const query = safeText(search, 256);
    if (query) {
      clauses.push(`(
        c.title LIKE @search ESCAPE '\\'
        OR c.summary LIKE @search ESCAPE '\\'
        OR c.first_prompt_preview LIKE @search ESCAPE '\\'
        OR c.last_message_preview LIKE @search ESCAPE '\\'
        OR w.display_name LIKE @search ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM agent_artifacts a
          WHERE a.conversation_id = c.conversation_id
            AND a.display_value LIKE @search ESCAPE '\\'
        )
      )`);
      params.search = `%${query.replace(/[\\%_]/g, (value) => `\\${value}`)}%`;
    }
    params.limit = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));
    params.offset = Math.max(0, Number(offset) || 0);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`
      SELECT c.*, w.display_name AS workspace_name,
             w.canonical_path AS workspace_path, w.repo_root,
             r.device_id, r.device_name, r.runtime, r.provider, r.model, r.native_config,
             r.permission_profile, r.status, r.started_at, r.exited_at,
             -- The session this conversation's current run belongs to. The
             -- run knows the session id it was started under, and the
             -- conversation knows the run. Without this the link between a
             -- conversation and its session exists only for the runs this
             -- device started itself.
             r.originrouter_session_id AS session_id,
             (SELECT COUNT(*) FROM agent_artifacts a
              WHERE a.conversation_id = c.conversation_id) AS artifact_count
      FROM agent_conversations c
      LEFT JOIN agent_workspaces w ON w.workspace_id = c.workspace_id
      LEFT JOIN agent_runs r ON r.run_id = (
        SELECT r2.run_id FROM agent_runs r2
        WHERE r2.conversation_id = c.conversation_id
        -- Prefer the run that is still open. A conversation can be resumed many
        -- times, and picking purely by started_at made the card flip between
        -- the live run and the previous, finished one on the next sync.
        ORDER BY
          CASE WHEN r2.status IN ('running', 'starting', 'waiting_approval',
                                  'waiting_input', 'waiting_device')
               THEN 0 ELSE 1 END,
          r2.started_at DESC, r2.rowid DESC LIMIT 1
      )
      ${where}
      ORDER BY c.last_activity_at DESC, c.conversation_id DESC
      LIMIT @limit OFFSET @offset
    `).all(params);
    return rows.map(publicConversation);
  }

  // The registry rebuilds its detached half from these runs when the daemon
  // restarts. One row per run — not one per conversation — because the App
  // addresses history and presence by the run's session id, and a resumed
  // conversation is several runs folded onto one row.
  listRunsForRegistry({ limit = 200 } = {}) {
    const params = {
      limit: Math.max(1, Math.min(MAX_LIMIT, Number(limit) || 200)),
    };
    return this.db.prepare(`
      SELECT r.originrouter_session_id, r.conversation_id, r.run_id,
             r.device_id, r.device_name, r.runtime, r.provider, r.model, r.native_config,
             r.started_by, r.pid, r.status, r.started_at, r.exited_at, r.last_turn_at,
             c.agent_type, c.native_session_id, c.title, c.transcript_locator,
             c.last_activity_at,
             w.canonical_path AS workspace_path
      FROM agent_runs r
      JOIN agent_conversations c ON c.conversation_id = r.conversation_id
      LEFT JOIN agent_workspaces w ON w.workspace_id = c.workspace_id
      ORDER BY r.started_at DESC, r.rowid DESC
      LIMIT @limit
    `).all(params);
  }

  listExpiredStoppedConversationIds({ cutoffIso, exitedBeforeIso = null, limit = 20 } = {}) {
    const cutoff = iso(cutoffIso);
    const exitedBefore = exitedBeforeIso ? iso(exitedBeforeIso) : "";
    const boundedLimit = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || 20));
    return this.db.prepare(`
      SELECT c.conversation_id
      FROM agent_conversations c
      WHERE c.last_activity_at <= @cutoff
        AND (c.restored_at IS NULL OR c.restored_at <= @cutoff)
        AND substr(c.conversation_id, 1, 4) <> 'acr_'
        AND substr(c.conversation_id, 1, 7) NOT IN ('collab-', 'remote-')
        AND NOT EXISTS (
          SELECT 1 FROM agent_runs r
          WHERE r.conversation_id = c.conversation_id
            AND (
              r.status NOT IN ('stopped', 'completed', 'failed', 'exited', 'cancelled', 'canceled')
              OR r.started_by IN ('collaboration-runtime', 'collaboration-remote')
              OR substr(r.run_id, 1, 4) = 'acr_'
              OR substr(COALESCE(r.originrouter_session_id, ''), 1, 7) IN ('collab-', 'remote-')
              OR (@exitedBefore <> '' AND r.exited_at IS NOT NULL AND r.exited_at <> '' AND r.exited_at > @exitedBefore)
            )
        )
      ORDER BY c.last_activity_at ASC, c.conversation_id ASC
      LIMIT @limit
    `).all({ cutoff, exitedBefore, limit: boundedLimit }).map((row) => row.conversation_id);
  }

  listConversationPage({
    collection = "history",
    search = "",
    agent = "",
    deviceId = "",
    workspaceId = "",
    page = 1,
    pageSize = 20,
    autoArchiveDays = 30,
    includeCollaboration = true,
  } = {}) {
    const normalizedCollection = collection === "archived" ? "archived" : "history";
    const normalizedPage = Math.max(1, Number(page) || 1);
    const normalizedPageSize = Math.max(1, Math.min(100, Number(pageSize) || 20));
    const normalizedArchiveDays = Math.max(0, Math.min(3650, Number(autoArchiveDays) || 0));
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const clauses = [
      CONFIRMED_HISTORY_SQL,
      "COALESCE(r.status, 'stopped') NOT IN ('running', 'waiting_approval', 'waiting_input', 'waiting_device', 'starting')",
    ];
    if (!includeCollaboration) {
      clauses.push("COALESCE(r.started_by, '') NOT IN ('collaboration-runtime', 'collaboration-remote')");
      clauses.push("substr(COALESCE(r.run_id, ''), 1, 4) <> 'acr_'");
      clauses.push("substr(COALESCE(r.originrouter_session_id, ''), 1, 7) <> 'collab-'");
    }
    const params = {
      pageSize: normalizedPageSize,
      offset,
      autoArchiveDays: normalizedArchiveDays,
      archiveCutoff: new Date(
        this.now().getTime() - normalizedArchiveDays * 86400000,
      ).toISOString(),
    };
    if (safeText(agent, 32)) {
      clauses.push("c.agent_type = @agent");
      params.agent = safeText(agent, 32);
    }
    if (safeText(deviceId, 191)) {
      clauses.push("r.device_id = @deviceId");
      params.deviceId = safeText(deviceId, 191);
    }
    if (safeText(workspaceId, 96)) {
      clauses.push("c.workspace_id = @workspaceId");
      params.workspaceId = safeText(workspaceId, 96);
    }
    const query = safeText(search, 256);
    if (query) {
      clauses.push(`(
        c.title LIKE @search ESCAPE '\\'
        OR c.summary LIKE @search ESCAPE '\\'
        OR c.first_prompt_preview LIKE @search ESCAPE '\\'
        OR c.last_message_preview LIKE @search ESCAPE '\\'
        OR w.display_name LIKE @search ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM agent_artifacts a
          WHERE a.conversation_id = c.conversation_id
            AND a.display_value LIKE @search ESCAPE '\\'
        )
      )`);
      params.search = `%${query.replace(/[\\%_]/g, (value) => `\\${value}`)}%`;
    }
    const restoredOverride = "(c.restored_at IS NOT NULL AND c.last_activity_at <= c.restored_at)";
    const archivedExpression = `(NOT ${restoredOverride} AND (c.archived_at IS NOT NULL OR (@autoArchiveDays > 0 AND c.last_activity_at <= @archiveCutoff)))`;
    clauses.push(
      normalizedCollection === "archived"
        ? archivedExpression
        : `NOT ${archivedExpression}`,
    );
    const where = `WHERE ${clauses.join(" AND ")}`;
    const joins = `
      FROM agent_conversations c
      LEFT JOIN agent_workspaces w ON w.workspace_id = c.workspace_id
      LEFT JOIN agent_runs r ON r.run_id = (
        SELECT r2.run_id FROM agent_runs r2
        WHERE r2.conversation_id = c.conversation_id
        ORDER BY
          CASE WHEN r2.status IN ('running', 'starting', 'waiting_approval',
                                  'waiting_input', 'waiting_device')
               THEN 0 ELSE 1 END,
          r2.started_at DESC, r2.rowid DESC LIMIT 1
      )
    `;
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS count ${joins} ${where}`).get(params)?.count || 0,
    );
    const rows = this.db.prepare(`
      SELECT c.*, w.display_name AS workspace_name,
             w.canonical_path AS workspace_path, w.repo_root,
             r.device_id, r.device_name, r.runtime, r.provider, r.model, r.native_config,
             r.permission_profile, r.status, r.started_at, r.exited_at,
             -- The session this conversation's current run belongs to. The
             -- run knows the session id it was started under, and the
             -- conversation knows the run. Without this the link between a
             -- conversation and its session exists only for the runs this
             -- device started itself.
             r.originrouter_session_id AS session_id,
             (SELECT COUNT(*) FROM agent_artifacts a
              WHERE a.conversation_id = c.conversation_id) AS artifact_count
      ${joins}
      ${where}
      ORDER BY c.last_activity_at DESC, c.conversation_id DESC
      LIMIT @pageSize OFFSET @offset
    `).all(params);
    const totalPages = total > 0 ? Math.ceil(total / normalizedPageSize) : 0;
    return {
      conversations: rows.map(publicConversation),
      pagination: {
        page: normalizedPage,
        page_size: normalizedPageSize,
        total,
        total_pages: totalPages,
        has_more: normalizedPage < totalPages,
      },
    };
  }

  setConversationArchived(conversationId, archived) {
    const id = safeText(conversationId, 96);
    if (!id) return null;
    const now = iso(this.now());
    const result = this.db.prepare(`
      UPDATE agent_conversations
      SET archived_at = @archivedAt, restored_at = @restoredAt
      WHERE conversation_id = @conversationId
    `).run({
      conversationId: id,
      archivedAt: archived ? now : null,
      restoredAt: archived ? null : now,
    });
    return result.changes > 0 ? this.getConversation(id) : null;
  }

  nativeTitleRows(after = "", limit = 16) {
    return this.db.prepare(`
      SELECT conversation_id FROM agent_conversations WHERE conversation_id > ?
        AND native_session_id <> '' AND agent_type IN ('claude','codex','agy')
      ORDER BY conversation_id LIMIT ?
    `).all(after, limit);
  }

  nativeTitleRow(agent, nativeId) {
    const id = this.conversationIdForNativeSession(agent, nativeId);
    return id ? this.nativeTitleRowById(id) : null;
  }

  nativeTitleRowById(id) {
    if (this.isCollaborationConversation(id)) return null;
    return this.db.prepare(`
      SELECT c.*, (SELECT originrouter_session_id FROM agent_runs r WHERE r.conversation_id = c.conversation_id
        ORDER BY started_at DESC, run_id DESC LIMIT 1) AS session_id
      FROM agent_conversations c WHERE conversation_id = ?
    `).get(id);
  }

  applyOfflineTitle(row, native) {
    if (row.local_title_request && row.local_title_request !== native.title) return;
    if (row.title_is_custom && !row.local_title_request && !native.explicit) return;
    this.db.prepare(`UPDATE agent_conversations SET title=?, title_is_custom=?, local_title_request=''
      WHERE conversation_id=? AND native_session_id=? AND title_revision=0 AND local_title_request=? AND title=?`)
      .run(native.title, Number(native.explicit || row.local_title_request === native.title),
        row.conversation_id, row.native_session_id, row.local_title_request, row.title);
  }

  applyCloudTitle(row, state) {
    return this.db.prepare(`
      UPDATE agent_conversations SET title=?, title_revision=?, title_sync_pending=?, title_is_custom=?, local_title_request=''
      WHERE conversation_id=? AND agent_type=? AND native_session_id=? AND title_revision<=? AND local_title_request=?
    `).run(state.title, state.revision, Number(state.pending), Number(state.explicit),
      row.conversation_id, row.agent_type, row.native_session_id, state.revision, row.local_title_request).changes > 0;
  }

  renameConversation(conversationId, title) {
    const id = safeText(conversationId, 96);
    const nextTitle = safeText(title, 256);
    if (!id) throw new Error("conversationId is required");
    if (!nextTitle) throw new Error("title is required");
    const result = this.db.prepare(`
      UPDATE agent_conversations
      SET title = ?, local_title_request = ?, title_is_custom = 1, last_activity_at = MAX(last_activity_at, ?)
      WHERE conversation_id = ?
    `).run(nextTitle, nextTitle, iso(this.now()), id);
    return result.changes > 0 ? this.getConversation(id) : null;
  }

  getConversation(conversationId) {
    const id = safeText(conversationId, 96);
    if (!id) return null;
    let conversation = this.listConversations({
      conversationId: id, limit: 1, includeArchived: true, includeProvisional: true,
    })[0];
    if (!conversation) {
      // The App reopens a run by the session id it was given, and for a run
      // the App started itself that is not the conversation's id. The run
      // knows both, so the run is where the second id is found.
      const run = this.db.prepare(`
        SELECT conversation_id FROM agent_runs
        WHERE originrouter_session_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1
      `).get(id);
      if (run?.conversation_id) {
        conversation = this.listConversations({
          conversationId: run.conversation_id, limit: 1, includeArchived: true, includeProvisional: true,
        })[0];
      }
    }
    if (!conversation) return null;
    const catalogConversationId = conversation.conversation_id;
    return {
      ...conversation,
      runs: this.db.prepare(`
        SELECT run_id, originrouter_session_id, device_id, device_name, runtime,
               provider, model, permission_profile, started_by, pid, status, native_config,
               started_at, exited_at, exit_code, exit_signal
        FROM agent_runs WHERE conversation_id = ?
        ORDER BY started_at DESC, rowid DESC
      `).all(catalogConversationId),
      artifacts: this.db.prepare(`
        SELECT artifact_id, kind, locator, display_value,
               first_seen_at, last_seen_at
        FROM agent_artifacts WHERE conversation_id = ?
        ORDER BY last_seen_at DESC
      `).all(catalogConversationId),
    };
  }

  /**
   * Collaboration workers share the catalog so their durable provenance can
   * survive a daemon restart, but they are not ordinary Agent conversations.
   * Keep this check on the catalog boundary so deep-linked local API routes
   * cannot accidentally expose or mutate a collaboration conversation.
   */
  isCollaborationConversation(conversationId) {
    const id = safeText(conversationId, 96);
    if (!id) return false;
    let run = this.db.prepare(`
      SELECT run_id, originrouter_session_id, started_by
      FROM agent_runs
      WHERE conversation_id = ?
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).get(id);
    // Catalog lookup also accepts a session ID. Resolve that exact run so a
    // worker cannot escape the boundary through its alternate identifier.
    if (!run) {
      run = this.db.prepare(`
        SELECT run_id, originrouter_session_id, started_by
        FROM agent_runs WHERE originrouter_session_id = ? LIMIT 1
      `).get(id);
    }
    return isCollaborationSessionPayload(run || {});
  }

  getConversationTranscriptLocator(conversationId) {
    const id = safeText(conversationId, 96);
    if (!id) return "";
    const row = this.db.prepare(
      "SELECT transcript_locator FROM agent_conversations WHERE conversation_id = ? LIMIT 1",
    ).get(id);
    return canonicalPath(row?.transcript_locator);
  }

  listWorkspaces({ search = "", deviceId = "", limit = DEFAULT_LIMIT } = {}) {
    const clauses = [];
    const params = {
      limit: Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT)),
    };
    if (safeText(deviceId, 191)) {
      clauses.push("w.device_id = @deviceId");
      params.deviceId = safeText(deviceId, 191);
    }
    if (safeText(search, 256)) {
      clauses.push("(w.display_name LIKE @search OR w.canonical_path LIKE @search)");
      params.search = `%${safeText(search, 256)}%`;
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`
      SELECT w.workspace_id, w.device_id, w.display_name, w.canonical_path,
             w.repo_root, w.trusted, w.unattended_authorized_at,
             w.unattended_authorization_subject, w.created_at, w.updated_at,
             COUNT(c.conversation_id) AS conversation_count,
             MAX(c.last_activity_at) AS last_activity_at
      FROM agent_workspaces w
      LEFT JOIN agent_conversations c ON c.workspace_id = w.workspace_id
      ${where}
      GROUP BY w.workspace_id
      ORDER BY last_activity_at DESC, w.updated_at DESC
      LIMIT @limit
    `).all(params).map((row) => ({ ...row, trusted: Boolean(row.trusted) }));
  }

  getWorkspace(reference, { deviceId = "" } = {}) {
    const value = safeText(reference, 4096);
    if (!value) return null;
    const params = { reference: value };
    let deviceClause = "";
    if (safeText(deviceId, 191)) {
      deviceClause = " AND device_id = @deviceId";
      params.deviceId = safeText(deviceId, 191);
    }
    // Workspace ids are opaque database identifiers. Resolve those first so a
    // remote launch can run its preflight before it ever stats a protected
    // directory simply to retrieve workspace metadata.
    const byId = this.db.prepare(`
      SELECT workspace_id, device_id, display_name, canonical_path,
             repo_root, trusted, unattended_authorized_at,
             unattended_authorization_subject, created_at, updated_at
      FROM agent_workspaces
      WHERE workspace_id = @reference${deviceClause}
      LIMIT 1
    `).get(params);
    if (byId) return { ...byId, trusted: Boolean(byId.trusted) };
    const canonical = canonicalPath(value);
    const pathMatch = process.platform === "win32"
      ? "canonical_path = @canonical COLLATE NOCASE"
      : "canonical_path = @canonical";
    const row = this.db.prepare(`
      SELECT workspace_id, device_id, display_name, canonical_path,
             repo_root, trusted, unattended_authorized_at,
             unattended_authorization_subject, created_at, updated_at
      FROM agent_workspaces
      WHERE ${pathMatch}${deviceClause}
      LIMIT 1
    `).get({ ...params, canonical });
    return row ? { ...row, trusted: Boolean(row.trusted) } : null;
  }

  getRegisteredWorkspaceWithoutFilesystem(path, { deviceId = "" } = {}) {
    const requested = safeText(path, 4096);
    if (!requested) return null;
    const canonical = resolve(requested);
    const normalizedDeviceId = safeText(deviceId, 191);
    const pathMatch = process.platform === "win32"
      ? "canonical_path = @canonical COLLATE NOCASE"
      : "canonical_path = @canonical";
    const row = this.db.prepare(`
      SELECT workspace_id, device_id, display_name, canonical_path,
             repo_root, trusted, unattended_authorized_at,
             unattended_authorization_subject, created_at, updated_at
      FROM agent_workspaces
      WHERE ${pathMatch}
        AND (@deviceId = '' OR device_id = @deviceId)
      LIMIT 1
    `).get({ canonical, deviceId: normalizedDeviceId });
    return row ? { ...row, trusted: Boolean(row.trusted) } : null;
  }

  getTrustedWorkspaceForPath(path, { deviceId = "" } = {}) {
    let canonical;
    try {
      canonical = assertTrustableWorkspacePath(path);
    } catch {
      return null;
    }
    const normalizedDeviceId = safeText(deviceId, 191);
    const rows = this.db.prepare(`
      SELECT workspace_id, device_id, display_name, canonical_path,
             repo_root, trusted, unattended_authorized_at,
             unattended_authorization_subject, created_at, updated_at
      FROM agent_workspaces
      WHERE trusted = 1
        AND (@deviceId = '' OR device_id = @deviceId)
    `).all({ deviceId: normalizedDeviceId });
    const ancestor = rows
      .filter((row) => isWithinPath(canonical, row.canonical_path))
      .sort((left, right) => right.canonical_path.length - left.canonical_path.length)[0];
    if (!ancestor) return null;
    if (ancestor.canonical_path === canonical) {
      return { ...ancestor, trusted: true };
    }
    return {
      workspace_id: "",
      device_id: normalizedDeviceId || ancestor.device_id,
      display_name: basename(canonical) || canonical,
      canonical_path: canonical,
      repo_root: repositoryRoot(canonical),
      trusted: true,
      inherited_from_workspace_id: ancestor.workspace_id,
      unattended_authorized_at: ancestor.unattended_authorized_at,
      unattended_authorization_subject: ancestor.unattended_authorization_subject,
      created_at: ancestor.created_at,
      updated_at: ancestor.updated_at,
    };
  }

  trustWorkspace(path, { deviceId = "" } = {}) {
    const canonical = assertTrustableWorkspacePath(path);
    // Resolve the final path before persisting it. Symlink aliases therefore
    // converge on one trusted workspace and cannot be swapped after approval.
    try { lstatSync(canonical); } catch {
      throw workspaceTrustError("WORKSPACE_NOT_FOUND", "workspace directory does not exist");
    }
    const normalizedDeviceId = safeText(deviceId, 191);
    const workspaceId = stableId("workspace", normalizedDeviceId, canonical);
    const now = iso(this.now());
    this.db.prepare(`
      INSERT INTO agent_workspaces(
        workspace_id, device_id, display_name, canonical_path, repo_root,
        trusted, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(device_id, canonical_path) DO UPDATE SET
        display_name = excluded.display_name,
        repo_root = excluded.repo_root,
        trusted = 1,
        updated_at = excluded.updated_at
    `).run(
      workspaceId,
      normalizedDeviceId,
      basename(canonical) || canonical,
      canonical,
      repositoryRoot(canonical),
      now,
      now,
    );
    return this.getWorkspace(canonical, { deviceId: normalizedDeviceId });
  }

  recordOsScopeGrant({ scopeId, deviceId = "", subject = "" } = {}) {
    const normalizedScopeId = safeText(scopeId, 256);
    if (!normalizedScopeId) return null;
    const normalizedDeviceId = safeText(deviceId, 191);
    const normalizedSubject = safeText(subject, 4096);
    const grantedAt = iso(this.now());
    this.db.prepare(`
      INSERT INTO agent_os_scope_grants(scope_id, device_id, subject, granted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(device_id, scope_id) DO UPDATE SET
        subject = excluded.subject,
        granted_at = excluded.granted_at
    `).run(normalizedScopeId, normalizedDeviceId, normalizedSubject, grantedAt);
    return {
      scope_id: normalizedScopeId,
      device_id: normalizedDeviceId,
      subject: normalizedSubject,
      granted_at: grantedAt,
    };
  }

  clearOsScopeGrant({ scopeId, deviceId = "" } = {}) {
    const normalizedScopeId = safeText(scopeId, 256);
    if (!normalizedScopeId) return;
    const normalizedDeviceId = safeText(deviceId, 191);
    this.db.prepare(`
      DELETE FROM agent_os_scope_grants
      WHERE device_id = ? AND scope_id = ?
    `).run(normalizedDeviceId, normalizedScopeId);
  }

  getOsScopeGrant(scopeId, { deviceId = "" } = {}) {
    const normalizedScopeId = safeText(scopeId, 256);
    if (!normalizedScopeId) return null;
    const normalizedDeviceId = safeText(deviceId, 191);
    return this.db.prepare(`
      SELECT scope_id, device_id, subject, granted_at
      FROM agent_os_scope_grants
      WHERE device_id = ? AND scope_id = ?
      LIMIT 1
    `).get(normalizedDeviceId, normalizedScopeId) || null;
  }

  listOsScopeGrants({ deviceId = "" } = {}) {
    const normalizedDeviceId = safeText(deviceId, 191);
    return this.db.prepare(`
      SELECT scope_id, device_id, subject, granted_at
      FROM agent_os_scope_grants
      WHERE (? = '' OR device_id = ?)
      ORDER BY scope_id ASC
    `).all(normalizedDeviceId, normalizedDeviceId);
  }

  async authorizeWorkspaceForUnattended(path, { deviceId = "", subject = canonicalRuntimeSubject() } = {}) {
    const normalizedDeviceId = safeText(deviceId, 191);
    const normalizedSubject = safeText(subject, 4096);
    let requested = safeText(path, 4096);
    if (!requested) {
      throw workspaceTrustError("WORKSPACE_NOT_FOUND", "workspace path is required");
    }
    if (requested === "~") requested = homedir();
    else if (/^~[\\/]/.test(requested)) requested = join(homedir(), requested.slice(2));
    const absolute = resolve(requested);
    if (absolute === parse(absolute).root) {
      throw workspaceTrustError("WORKSPACE_UNSAFE", "filesystem root cannot be trusted as a workspace");
    }
    const systemRoots = process.platform === "win32"
      ? [join(parse(absolute).root, "Windows"), join(parse(absolute).root, "Program Files")]
      : ["/bin", "/dev", "/etc", "/proc", "/sbin", "/sys", "/System", "/usr"];
    if (systemRoots.some((root) => isWithinPath(absolute, root))) {
      throw workspaceTrustError("WORKSPACE_UNSAFE", "system directories cannot be trusted as Agent workspaces");
    }
    const scopeId = osProtectionScopeForPath(absolute, {
      execPath: normalizedSubject || process.execPath,
    });
    // Clear any previous grant via metadata-only lookup before probing so a
    // failed re-check never leaves a stale grant behind and never touches the
    // protected filesystem on the daemon thread prior to the child probe.
    const existing = this.getRegisteredWorkspaceWithoutFilesystem(absolute, {
      deviceId: normalizedDeviceId,
    });
    if (existing?.workspace_id) {
      this.db.prepare(`
        UPDATE agent_workspaces
        SET unattended_authorized_at = '', unattended_authorization_subject = ''
        WHERE workspace_id = ?
      `).run(existing.workspace_id);
    }
    try {
      // Fail fast on macOS FDA-only directories before spawning the probe.
      requireUnattendedWorkspace(absolute, { allowProtectedPaths: true, checkAccess: false });
      // Run the child-process probe BEFORE trustWorkspace() calls statSync/lstatSync,
      // so macOS TCC / FDA EPERM is surfaced as MACOS_TCC_DENIED / MACOS_FDA_REQUIRED
      // instead of being swallowed as WORKSPACE_NOT_FOUND.
      await preflightUnattendedWorkspaceAuthorizationAsync(absolute, {
        execPath: normalizedSubject || process.execPath,
      });
    } catch (error) {
      if (scopeId && [
        "MACOS_TCC_DENIED",
        "MACOS_FDA_REQUIRED",
        "WINDOWS_CFA_DENIED",
        "WORKSPACE_ACCESS_UNAVAILABLE",
      ].includes(error?.code)) {
        this.clearOsScopeGrant({ scopeId, deviceId: normalizedDeviceId });
      }
      throw error;
    }
    const workspace = this.trustWorkspace(absolute, { deviceId: normalizedDeviceId });
    const authorizedAt = iso(this.now());
    this.db.prepare(`
      UPDATE agent_workspaces
      SET unattended_authorized_at = ?, unattended_authorization_subject = ?, updated_at = ?
      WHERE workspace_id = ?
    `).run(authorizedAt, normalizedSubject, authorizedAt, workspace.workspace_id);
    const canonicalScopeId = osProtectionScopeForPath(workspace.canonical_path, {
      execPath: normalizedSubject || process.execPath,
    }) || scopeId;
    if (canonicalScopeId) {
      this.recordOsScopeGrant({
        scopeId: canonicalScopeId,
        deviceId: normalizedDeviceId,
        subject: normalizedSubject,
      });
    }
    return this.getWorkspace(workspace.workspace_id, { deviceId: normalizedDeviceId });
  }

  deleteCollaborationRunRecords(runId, { conversationIds = [], sessionIds = [] } = {}) {
    // Only collaboration-owned identities may be removed here; a regular
    // single-Agent conversation or session must never match.
    const collaborationOwned = (v) => (
      v.startsWith("collaboration:") || v.startsWith("collab-") || v.startsWith("remote-")
    );
    const cleanConvIds = [...new Set(conversationIds.map((v) => String(v || "").trim()).filter(collaborationOwned))];
    const cleanSessionIds = [...new Set(sessionIds.map((v) => String(v || "").trim()).filter(collaborationOwned))];
    const tx = this.db.transaction(() => {
      let deletedRuns = 0;
      let deletedConversations = 0;
      if (cleanSessionIds.length > 0) {
        const placeholders = cleanSessionIds.map(() => "?").join(", ");
        deletedRuns += this.db.prepare(
          `DELETE FROM agent_runs WHERE originrouter_session_id IN (${placeholders})`,
        ).run(...cleanSessionIds).changes;
      }
      if (cleanConvIds.length > 0) {
        const placeholders = cleanConvIds.map(() => "?").join(", ");
        this.db.prepare(
          `DELETE FROM agent_artifacts WHERE conversation_id IN (${placeholders})`,
        ).run(...cleanConvIds);
        deletedRuns += this.db.prepare(
          `DELETE FROM agent_runs WHERE conversation_id IN (${placeholders})`,
        ).run(...cleanConvIds).changes;
        this.db.prepare(
          `DELETE FROM agent_launch_receipts WHERE conversation_id IN (${placeholders})`,
        ).run(...cleanConvIds);
        deletedConversations += this.db.prepare(
          `DELETE FROM agent_conversations WHERE conversation_id IN (${placeholders})`,
        ).run(...cleanConvIds).changes;
      }
      return { run_id: runId, deletedRuns, deletedConversations };
    });
    return tx();
  }

  status() {
    const counts = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM agent_conversations) AS conversations,
        (SELECT COUNT(*) FROM agent_runs) AS runs,
        (SELECT COUNT(*) FROM agent_workspaces) AS workspaces,
        (SELECT COUNT(*) FROM agent_artifacts) AS artifacts
    `).get();
    return {
      schema_version: SCHEMA_VERSION,
      db_path: this.dbPath,
      ...counts,
    };
  }
}
