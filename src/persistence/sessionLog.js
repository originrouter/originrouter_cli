import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { ensureStateDir } from "./state.js";
import { activeAccountStateDir } from "./accounts.js";

const SESSION_LOG_FILE = "sessions.jsonl";

function sessionLogPath() {
  const stateDir = ensureStateDir();
  return join(activeAccountStateDir(stateDir), SESSION_LOG_FILE);
}

function withSessionLogLock(path, update) {
  const lock = new Database(`${path}.lock.sqlite3`);
  try {
    lock.pragma("busy_timeout = 5000");
    return lock.transaction(update).immediate();
  } finally {
    lock.close();
  }
}

function replaceLog(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function deletedRun(path, sessionId) {
  const file = join(dirname(path), "agent-catalog.sqlite3");
  if (!existsSync(file)) return false;
  const catalog = new Database(file, { readonly: true });
  try {
    const table = catalog.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_conversation_deletion_aliases'").get();
    return Boolean(table && catalog.prepare("SELECT 1 FROM agent_conversation_deletion_aliases WHERE kind='session' AND identifier=?").get(sessionId));
  } finally {
    catalog.close();
  }
}

export function withAgentRunFileWrite(stateDir, sessionId, write) {
  const path = join(stateDir, SESSION_LOG_FILE);
  return withSessionLogLock(path, () => deletedRun(path, sessionId) ? null : write());
}

function ensureFile(path) {
  if (!existsSync(path)) {
    writeFileSync(path, "");
    try {
      chmodSync(path, 0o600);
    } catch {}
  }
}

// Append a `running` entry for a freshly started session.
// Best-effort: failures are swallowed by the caller (see localAgentSession.js /
// sessionManager.js) so that a broken log file does not abort the session.
export function appendSessionStart(entry) {
  const path = sessionLogPath();
  withAgentRunFileWrite(dirname(path), entry.sessionId, () => {
    ensureFile(path);
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
  });
}

// Mark the matching session as exited. We rewrite the whole file because the
// JSONL file is small (tens of entries), and partial-rewrite on disk would
// risk corruption if the process dies mid-write. A full rewrite is atomic
// from the perspective of "the file is consistent at any point".
export function patchSessionExit({ sessionId, status, code, signal, exitedAt }) {
  const path = sessionLogPath();
  return withSessionLogLock(path, () => patchExit(path, { sessionId, status, code, signal, exitedAt }));
}

function patchExit(path, { sessionId, status, code, signal, exitedAt }) {
  if (!existsSync(path)) return;
  const lines = readFileSync(path, "utf8").split("\n");
  let mutated = false;

  const next = lines.map((line) => {
    if (!line.trim() || mutated) return line;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return line;
    }
    if (record.sessionId !== sessionId) return line;
    if (record.status === "exited") return line;
    mutated = true;
    return JSON.stringify({
      ...record,
      status: status || "exited",
      code: code ?? null,
      signal: signal ?? null,
      exitedAt: exitedAt || new Date().toISOString(),
    });
  });

  if (mutated) {
    replaceLog(path, next.join("\n"));
  }
}

export function removeSessionLogEntries(stateDir, sessionIds) {
  if (!sessionIds.length) return;
  const path = join(stateDir, SESSION_LOG_FILE);
  const ids = new Set(sessionIds);
  withSessionLogLock(path, () => {
    if (!existsSync(path)) return;
    const lines = readFileSync(path, "utf8").split("\n");
    const kept = lines.filter((line) => {
      try { return !ids.has(JSON.parse(line)?.sessionId); } catch { return true; }
    });
    if (kept.length !== lines.length) replaceLog(path, kept.join("\n"));
  });
}

export function readSessions() {
  const path = sessionLogPath();
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // skip malformed line, keep the rest
    }
  }
  return records;
}
