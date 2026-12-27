import { chmodSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";

import { activeAccountStateDir } from "../persistence/accounts.js";
import { count, normalizedModel, sumTokens, tokenFields, tokens } from "./usageTypes.js";

const tokenColumns = [...tokenFields, "totalTokens"].map((key) =>
  [key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`), key]);
const tokenSelect = tokenColumns.map(([column, key]) => `${column} AS ${key}`).join(", ");
const tokenSchema = tokenColumns.map(([column]) => `${column} INTEGER NOT NULL`).join(", ");
const tokenNames = tokenColumns.map(([column]) => column).join(", ");
const tokenJSON = tokenColumns.map(([, key]) => `json_extract(input.payload, '$.${key}')`).join(", ");
const lastInputColumns = ["last_uncached_input_tokens", "last_cache_read_tokens", "last_cache_write_tokens"];

function sessionContext(context, meta) {
  const usedTokens = context && Object.hasOwn(context, "usedTokens")
    ? context.usedTokens : meta?.context_used_tokens ?? null;
  const windowUnreliable = context?.windowUnreliable === true;
  const windowTokens = windowUnreliable ? null : context && Object.hasOwn(context, "windowTokens")
    ? context.windowTokens : meta?.context_window_tokens ?? null;
  const { cacheReadTokens, uncachedInputTokens, cacheWriteTokens } = context?.lastInput ?? {
    cacheReadTokens: meta?.last_cache_read_tokens,
    uncachedInputTokens: meta?.last_uncached_input_tokens,
    cacheWriteTokens: meta?.last_cache_write_tokens,
  };
  const lastInput = cacheReadTokens == null && uncachedInputTokens == null && cacheWriteTokens == null
    ? null : { cacheReadTokens: count(cacheReadTokens), uncachedInputTokens: count(uncachedInputTokens),
      cacheWriteTokens: count(cacheWriteTokens) };
  return { usedTokens, windowTokens, ...(windowUnreliable ? { windowUnreliable } : {}), lastInput };
}

function compareTotals(a, b) {
  return b.totals.totalTokens - a.totals.totalTokens;
}

const recordSelect = `native_session_id AS nativeSessionId, agent_type AS agentType,
  workspace_path AS workspacePath, recorded_at AS recordedAt, date_key AS dateKey, model, raw_model AS rawModel, ${tokenSelect}`;

const descendants = `
  WITH RECURSIVE family(id) AS (
    SELECT native_session_id FROM session_meta WHERE agent_type = @agent AND native_session_id = @id
    UNION
    SELECT s.native_session_id FROM session_meta s JOIN family ON s.parent_session_id = family.id
    WHERE s.agent_type = @agent
  )`;

export class UsageLedger {
  constructor({ stateDir, dbPath = join(activeAccountStateDir(stateDir), "usage-ledger.sqlite3") }) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      closeSync(openSync(dbPath, "a", 0o600));
      chmodSync(dbPath, 0o600);
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.function("usage_normalized_model", { deterministic: true }, normalizedModel);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_files (
        file_path TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        file_size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        parser_version INTEGER NOT NULL,
        parser_state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_usage_files_native
        ON indexed_files(agent_type,native_session_id);
      CREATE TABLE IF NOT EXISTS usage_records (
        agent_type TEXT NOT NULL, native_session_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
        parent_session_id TEXT, workspace_path TEXT, origin TEXT NOT NULL,
        model TEXT NOT NULL, raw_model TEXT NOT NULL, recorded_at TEXT NOT NULL, date_key TEXT NOT NULL,
        ${tokenSchema},
        cost_micros INTEGER, cost_currency TEXT, cost_source TEXT,
        PRIMARY KEY(agent_type,native_session_id,dedupe_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_usage_daily ON usage_records(date_key,agent_type,model);
      CREATE INDEX IF NOT EXISTS idx_usage_parent ON usage_records(parent_session_id);
      CREATE INDEX IF NOT EXISTS idx_usage_workspace ON usage_records(agent_type,workspace_path,date_key);
      CREATE TABLE IF NOT EXISTS session_meta (
        agent_type TEXT NOT NULL, native_session_id TEXT NOT NULL, parent_session_id TEXT,
        workspace_path TEXT, title TEXT, first_at TEXT, last_at TEXT,
        turn_count INTEGER NOT NULL, tool_call_count INTEGER NOT NULL, compaction_count INTEGER NOT NULL,
        context_used_tokens INTEGER, context_window_tokens INTEGER,
        latest_model TEXT NOT NULL, latest_raw_model TEXT NOT NULL, origin TEXT NOT NULL,
        last_uncached_input_tokens INTEGER, last_cache_read_tokens INTEGER, last_cache_write_tokens INTEGER,
        PRIMARY KEY(agent_type,native_session_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_usage_meta_parent ON session_meta(agent_type,parent_session_id);
      CREATE INDEX IF NOT EXISTS idx_usage_meta_native ON session_meta(native_session_id);
      -- Retain file provenance so deleting, moving or replacing one copy of a
      -- transcript can restore rows from another copy of the same transcript.
      CREATE TABLE IF NOT EXISTS usage_file_records (
        file_path TEXT NOT NULL, dedupe_key TEXT NOT NULL, ordinal INTEGER NOT NULL,
        recorded_at TEXT NOT NULL, date_key TEXT NOT NULL, raw_model TEXT, payload TEXT NOT NULL,
        PRIMARY KEY(file_path,dedupe_key)
      ) STRICT;
    `);
    this.db.transaction(() => {
      const columns = new Set(this.db.pragma("table_info(session_meta)").map(({ name }) => name));
      for (const column of lastInputColumns) {
        if (!columns.has(column)) this.db.exec(`ALTER TABLE session_meta ADD COLUMN ${column} INTEGER`);
      }
    }).immediate();
    this.fileStatement = this.db.prepare("SELECT * FROM indexed_files WHERE file_path = ?");
    this.filesForNative = this.db.prepare(`SELECT * FROM indexed_files
      WHERE agent_type = ? AND native_session_id = ? ORDER BY mtime_ms DESC, file_path`);
    this.metaStatement = this.db.prepare("SELECT * FROM session_meta WHERE agent_type = ? AND native_session_id = ?");
    this.removeFile = this.db.transaction((path) => {
      const prior = this.file(path);
      if (!prior) return;
      this.db.prepare("DELETE FROM usage_file_records WHERE file_path = ?").run(path);
      this.db.prepare("DELETE FROM indexed_files WHERE file_path = ?").run(path);
      this.#materialize(prior.agent_type, prior.native_session_id);
    });
    this.writeFile = this.db.transaction(({ path, agent, mtime, size, offset, version, state, records, rebuild }) => {
      const old = this.file(path);
      if (rebuild) this.db.prepare("DELETE FROM usage_file_records WHERE file_path = ?").run(path);
      this.db.prepare(`INSERT OR REPLACE INTO indexed_files VALUES (?,?,?,?,?,?,?,?,?)`).run(
        path, agent, state.meta.nativeSessionId, mtime, size, offset, version, JSON.stringify(state), new Date().toISOString());
      const insert = this.db.prepare("INSERT OR REPLACE INTO usage_file_records VALUES (?,?,?,?,?,?,?)");
      for (const record of records.values()) {
        insert.run(path, record.id, record.ordinal, record.recordedAt, record.dateKey, record.rawModel,
          JSON.stringify(record.value));
      }
      this.#materialize(agent, state.meta.nativeSessionId);
      if (old && old.native_session_id !== state.meta.nativeSessionId) {
        this.#materialize(old.agent_type, old.native_session_id);
      }
    });
  }

  close() {
    if (this.db.open) this.db.close();
  }

  file(path) {
    return this.fileStatement.get(path);
  }

  paths(agent, nativeSessionId) {
    return this.filesForNative.all(agent, nativeSessionId).map((row) => row.file_path);
  }

  indexedPaths(agent) {
    return this.db.prepare("SELECT file_path FROM indexed_files WHERE agent_type = ?").all(agent)
      .map((row) => row.file_path);
  }

  #materialize(agent, id) {
    this.db.prepare("DELETE FROM usage_records WHERE agent_type = ? AND native_session_id = ?").run(agent, id);
    const files = this.filesForNative.all(agent, id);
    if (!files.length) {
      this.db.prepare("DELETE FROM session_meta WHERE agent_type = ? AND native_session_id = ?").run(agent, id);
      return;
    }
    const states = files.map((file) => JSON.parse(file.parser_state_json));
    const first = states[0];
    const meta = first.meta;
    const extra = first.extra || {};
    const origin = first.origin;
    const parent = extra.parentSessionId || meta.parentSessionId || null;
    const workspace = meta.workspacePath || extra.workspacePath || null;
    const title = extra.title || meta.title || null;
    const latestRaw = meta.latestRawModel || extra.rawModel || "unknown";
    const firstAt = states.map((state) => state.meta.firstAt).filter(Boolean).sort()[0] ?? null;
    const lastAt = states.map((state) => state.meta.lastAt).filter(Boolean).sort().at(-1) ?? null;
    const sizeOf = (field) => new Set(states.flatMap((state) => state[field])).size;
    this.db.prepare(`INSERT OR REPLACE INTO session_meta (
      agent_type, native_session_id, parent_session_id, workspace_path, title, first_at, last_at,
      turn_count, tool_call_count, compaction_count, context_used_tokens, context_window_tokens,
      latest_model, latest_raw_model, origin,
      last_uncached_input_tokens, last_cache_read_tokens, last_cache_write_tokens
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      agent, id, parent, workspace, title, firstAt, lastAt, sizeOf("turns"), sizeOf("tools"), sizeOf("compactions"),
      meta.contextUsedTokens ?? null, meta.contextWindowTokens ?? null, normalizedModel(agent, latestRaw), latestRaw, origin,
      meta.lastUncachedInputTokens ?? null, meta.lastCacheReadTokens ?? null, meta.lastCacheWriteTokens ?? null);
    this.db.prepare(`
      INSERT INTO usage_records(
        agent_type,native_session_id,dedupe_key,parent_session_id,workspace_path,origin,
        model,raw_model,recorded_at,date_key,${tokenNames}
      )
      SELECT @agent,@id,input.dedupe_key,@parent,@workspace,@origin,
        usage_normalized_model(@agent,COALESCE(input.raw_model,@fallback)),
        COALESCE(input.raw_model,@fallback),input.recorded_at,input.date_key,${tokenJSON}
      FROM (
        SELECT r.*, ROW_NUMBER() OVER (
          PARTITION BY r.dedupe_key ORDER BY f.mtime_ms DESC, r.ordinal DESC, r.file_path
        ) AS priority
        FROM indexed_files f JOIN usage_file_records r ON r.file_path=f.file_path
        WHERE f.agent_type=@agent AND f.native_session_id=@id
      ) input WHERE input.priority=1
    `).run({ agent, id, parent, workspace, origin, fallback: extra.rawModel || "unknown" });
  }

  natives(id) {
    return this.db.prepare("SELECT agent_type FROM session_meta WHERE native_session_id = ?").all(id)
      .map((row) => row.agent_type);
  }

  family(agent, id) {
    return this.db.prepare(`${descendants} SELECT id FROM family`).all({ agent, id }).map((row) => row.id);
  }

  sessionUsage({ agent, nativeSessionId, sessionId, context, routedCost, indexing }) {
    const key = { agent, id: nativeSessionId };
    const meta = this.metaStatement.get(agent, nativeSessionId);
    if (!meta) return null;
    const family = this.db.prepare(`${descendants}
      SELECT session_meta.* FROM session_meta JOIN family ON family.id=session_meta.native_session_id
      WHERE agent_type=@agent AND native_session_id!=@id`).all(key);
    const rows = this.db.prepare(`${descendants}
      SELECT ${recordSelect} FROM usage_records r JOIN family ON family.id=r.native_session_id
      WHERE agent_type=@agent`).all(key);
    const primary = sumTokens(rows.filter((row) => row.nativeSessionId === nativeSessionId));
    const childRows = rows.filter((row) => row.nativeSessionId !== nativeSessionId);
    const children = Map.groupBy(childRows, (row) => row.nativeSessionId);
    const models = Map.groupBy(rows, (row) => JSON.stringify([row.model, row.rawModel]));
    return {
      schemaVersion: 1, sessionId, nativeSessionId, agentType: agent, origin: meta.origin,
      workspacePath: meta.workspace_path, title: meta.title, createdAt: meta.first_at, updatedAt: meta.last_at,
      turnCount: meta.turn_count, toolCallCount: meta.tool_call_count, compactionCount: meta.compaction_count,
      latestModel: meta.latest_model, latestRawModel: meta.latest_raw_model,
      context: sessionContext(context, meta),
      totals: sumTokens(rows),
      primary,
      subagents: {
        count: family.length,
        totals: sumTokens(childRows),
        items: family.map((child) => ({
          sessionId: child.native_session_id,
          title: child.title,
          model: child.latest_model,
          totals: sumTokens(children.get(child.native_session_id) || []),
        })).sort(compareTotals),
      },
      byModel: [...models.values()].map((group) => ({
        model: group[0].model, rawModel: group[0].rawModel, totals: sumTokens(group),
      })).sort(compareTotals),
      routedCost: routedCost ?? null,
      indexing,
    };
  }

  emptySession({ agent, sessionId, nativeSessionId, origin, context, routedCost, indexing, title, workspacePath, createdAt }) {
    return {
      schemaVersion: 1, sessionId, nativeSessionId, agentType: agent, origin,
      title: title ?? null, workspacePath: workspacePath ?? null, createdAt: createdAt ?? null, updatedAt: null,
      turnCount: 0, toolCallCount: 0, compactionCount: 0, latestModel: null, latestRawModel: null,
      context: sessionContext(context),
      totals: tokens(), primary: tokens(), subagents: { count: 0, totals: tokens(), items: [] },
      byModel: [], routedCost: routedCost ?? null, indexing,
    };
  }

  records({ from, to, agent = "all", origin = "all", grouped = false }) {
    const fields = grouped ? `native_session_id AS nativeSessionId, agent_type AS agentType,
      workspace_path AS workspacePath, date_key AS dateKey, model,
      ${tokenColumns.map(([column, key]) => `SUM(${column}) AS ${key}`).join(", ")}`
      : recordSelect;
    const group = grouped ? "GROUP BY date_key,agent_type,model,native_session_id,workspace_path" : "";
    return this.db.prepare(`SELECT ${fields} FROM usage_records
      WHERE date_key BETWEEN @from AND @to AND (@agent='all' OR agent_type=@agent)
        AND (@origin='all' OR origin=@origin) ${group} ORDER BY date_key,agent_type,model`)
      .all({ from, to, agent, origin });
  }
}
