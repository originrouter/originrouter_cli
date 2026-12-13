import { SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { removeAgyCompactionOutcomes } from "../adapters/agy/history.js";
import { isAccountStateDir } from "../persistence/accounts.js";
import { AgentCatalog } from "../persistence/agentCatalog.js";
import { removeSessionLogEntries } from "../persistence/sessionLog.js";
import { captureRelayAccountContext, requestAgentDeletionSync } from "./bridgeReporter.js";

// pending_cloud is durable across restarts. A lookup can only add aliases for
// this device, while an explicit user deletion can remove the account copy.
const pendingAccountDeletion = 1;
const pendingDeviceAliases = 2;

const terminalStatuses = new Set(["stopped", "completed", "failed", "exited", "cancelled", "canceled"]);
const validId = (value, max = 96) => typeof value === "string"
  && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_.:@~-]*$/.test(value);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function validReceipt(receipt) {
  return validId(receipt?.conversation_id) && receipt.state === "removed"
    && Array.isArray(receipt.session_ids)
    && receipt.session_ids.every((id) => validId(id, 64)) && Array.isArray(receipt.conversation_ids)
    && receipt.conversation_ids.every((id) => validId(id));
}

export function checkNativeAgentResume(stateDir, agent, nativeSessionId) {
  if (!nativeSessionId) return;
  const catalog = new AgentCatalog({ stateDir });
  try {
    catalog.requireUndeletedIdentity({ agent, nativeSessionId });
  } finally {
    catalog.close();
  }
}

export async function checkRemoteAgentResume(payload, stateDir, send = requestAgentDeletionSync) {
  const id = payload.resumeConversationId || payload.resume_conversation_id;
  if (!id) return;
  const result = await send({ action: "check", id, identity: {
    agent_type: payload.agentType || payload.agent_type || "",
    native_session_id: payload.nativeSessionId || payload.native_session_id || "",
  } }, captureRelayAccountContext(stateDir));
  if (result.ok && result.data.deleted === true) {
    throw failure("agent_conversation_deleted", "Agent conversation was deleted");
  }
  if (result.status !== 404 && (!result.ok || result.data.deleted !== false)) {
    throw failure("agent_deletion_check_unavailable", "Could not verify that this Agent conversation is available. Retry the resume.");
  }
}

function readDeletion(catalog, id) {
  const db = catalog.db;
  const row = db.prepare(`SELECT d.* FROM agent_conversation_deletions d
    JOIN agent_conversation_deletion_aliases a USING (conversation_id)
    WHERE a.kind IN ('conversation', 'session') AND a.identifier=?
    ORDER BY a.kind LIMIT 1`).get(id);
  if (!row) return null;
  const aliases = db.prepare("SELECT kind, identifier FROM agent_conversation_deletion_aliases WHERE conversation_id=?").all(row.conversation_id);
  return { ...row,
    session_ids: aliases.filter((a) => a.kind === "session").map((a) => a.identifier),
    conversation_ids: aliases.filter((a) => a.kind === "conversation").map((a) => a.identifier),
  };
}

function mark(catalog, id, remote, fromLookup) {
  const db = catalog.db;
  return db.transaction(() => {
    const prior = readDeletion(catalog, id);
    if (prior && !remote) return prior;
    const local = catalog.getConversation(id);
    const agent = local?.agent_type || remote?.agent_type || prior?.agent_type || "";
    const native = local?.native_session_id || remote?.native_session_id || prior?.native_session_id || "";
    const ids = new Set([id, ...(remote?.conversation_ids || []), ...(prior?.conversation_ids || [])]);
    if (local) ids.add(local.conversation_id);
    if (remote) {
      ids.add(remote.conversation_id);
      for (const sessionId of remote.session_ids) {
        const run = db.prepare("SELECT conversation_id FROM agent_runs WHERE originrouter_session_id=?").get(sessionId);
        if (run) ids.add(run.conversation_id);
      }
    }
    if (agent && native) {
      const matches = db.prepare("SELECT conversation_id FROM agent_conversations WHERE agent_type=? AND native_session_id=?").all(agent, native);
      for (const row of matches) ids.add(row.conversation_id);
    }
    const rows = [...ids].map((key) => catalog.getConversation(key)).filter(Boolean);
    if (!rows.length && !remote) throw failure("agent_conversation_not_found", "Agent conversation not found");
    if (rows.some((row) => catalog.isCollaborationConversation(row.conversation_id))) {
      throw failure("agent_conversation_not_found", "Use the collaboration session to manage this Agent");
    }
    const runs = rows.flatMap((row) => row.runs);
    if (runs.some((run) => !terminalStatuses.has(run.status))) {
      throw failure("agent_conversation_active", "Stop all runs before deleting this conversation");
    }
    const canonical = prior?.conversation_id || local?.conversation_id || id;
    const sessionIds = new Set([...(remote?.session_ids || []), ...(prior?.session_ids || []),
      ...runs.map((run) => run.originrouter_session_id)]);
    for (const row of rows) ids.add(row.conversation_id);
    ids.add(canonical);
    db.prepare(`INSERT INTO agent_conversation_deletions
      (conversation_id,agent_type,native_session_id,requested_at,pending_cloud)
      VALUES (?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET
      agent_type=excluded.agent_type,native_session_id=excluded.native_session_id,local_cleaned=0`)
      .run(canonical, agent, native, catalog.now().toISOString(), isAccountStateDir(catalog.stateDir) ? (fromLookup ? pendingDeviceAliases : pendingAccountDeletion) : 0);
    const remember = db.prepare("INSERT OR IGNORE INTO agent_conversation_deletion_aliases VALUES (?,?,?)");
    for (const key of ids) remember.run("conversation", key, canonical);
    for (const sessionId of sessionIds) remember.run("session", sessionId, canonical);
    if (agent && native) remember.run(`native:${agent.toLowerCase()}`, native, canonical);
    for (const row of rows) {
      for (const table of ["agent_artifacts", "agent_launch_receipts", "agent_catalog_insert_queue", "agent_catalog_preview_queue", "agent_runs", "agent_conversations"]) {
        db.prepare(`DELETE FROM ${table} WHERE conversation_id=?`).run(row.conversation_id);
      }
    }
    return { ...readDeletion(catalog, canonical), session_ids: [...sessionIds] };
  }).immediate();
}

function cleanDevice(catalog, deletion) {
  if (deletion.local_cleaned) return;
  removeSessionLogEntries(catalog.stateDir, deletion.session_ids);
  const attachments = new SessionAttachmentStore(catalog.stateDir);
  for (const key of new Set([deletion.conversation_id, ...deletion.conversation_ids, ...deletion.session_ids])) {
    attachments.deleteConversationAttachments(key);
  }
  for (const id of deletion.session_ids) {
    const digest = createHash("sha256").update(id).digest("hex");
    rmSync(join(catalog.stateDir, "audit", "sessions", `${digest}.jsonl`), { force: true });
  }
  if (deletion.agent_type === "agy") {
    removeAgyCompactionOutcomes(catalog.stateDir, deletion.native_session_id);
  }
  catalog.db.prepare("UPDATE agent_conversation_deletions SET local_cleaned=1 WHERE conversation_id=?")
    .run(deletion.conversation_id);
}

export function deleteLocalAgentConversation(catalog, id, remote = null, { fromLookup = false } = {}) {
  if (!validId(id)) throw failure("invalid_conversation_id", "Invalid Agent conversation id");
  const task = mark(catalog, id, remote, fromLookup);
  try {
    cleanDevice(catalog, task);
  } catch (error) {
    if (remote) throw error;
    // The marker is durable. Retry file cleanup on the next daemon pass.
  }
  const state = task.pending_cloud === pendingAccountDeletion ? "sync_pending" : "removed";
  return { conversation_id: task.conversation_id, session_ids: task.session_ids,
    conversation_ids: task.conversation_ids, agent_type: task.agent_type,
    native_session_id: task.native_session_id, state };
}

export function resumeLocalAgentDeletions(catalog) {
  const rows = catalog.db.prepare("SELECT conversation_id FROM agent_conversation_deletions WHERE local_cleaned=0").all();
  for (const row of rows) {
    try {
      cleanDevice(catalog, readDeletion(catalog, row.conversation_id));
    } catch (error) {
      console.error(`[agent-history] local cleanup deferred: ${error.code || error.name}`);
    }
  }
}

async function sendDeviceHistory(send, account, task, sessionIds) {
  let receipt;
  for (let offset = 0; offset === 0 || offset < sessionIds.length; offset += 200) {
    const result = await send({ action: "delete", id: receipt?.conversation_id || task.conversation_id, identity: {
      agent_type: ["claude", "codex", "agy"].includes(task.agent_type) ? task.agent_type : "unknown",
      native_session_id: task.native_session_id || "",
      local_only: task.pending_cloud === pendingDeviceAliases,
      session_ids: sessionIds.slice(offset, offset + 200),
    } }, account);
    if (!result?.ok || !validReceipt(result.data)) return null;
    receipt = result.data;
  }
  return receipt;
}

export async function syncAgentConversationDeletions(catalog, stateDir, send = requestAgentDeletionSync, { outgoingOnly = false } = {}) {
  resumeLocalAgentDeletions(catalog);
  const account = captureRelayAccountContext(stateDir);
  if (account.expectedAccountStateDir !== catalog.stateDir) return false;
  const now = Date.now();
  const outgoing = catalog.db.prepare(`SELECT conversation_id FROM agent_conversation_deletions
    WHERE pending_cloud<>0 AND local_cleaned=1 AND next_cloud_attempt<=?
    ORDER BY next_cloud_attempt, requested_at LIMIT 50`).all(now);
  for (const row of outgoing) {
    const task = readDeletion(catalog, row.conversation_id);
    const receipt = await sendDeviceHistory(send, account, task, task.session_ids);
    if (!receipt) {
      delayCloudCheck(catalog, row.conversation_id, now);
      continue;
    }
    let merged;
    try {
      merged = deleteLocalAgentConversation(catalog, task.conversation_id, receipt);
    } catch (error) {
      delayCloudCheck(catalog, row.conversation_id, now);
      if (error.code !== "agent_conversation_active") {
        console.error(`[agent-history] local cleanup deferred: ${error.code || error.name}`);
      }
      continue;
    }
    // A receipt may link a legacy local catalog row with additional runs
    // that neither side included in the request or response.
    const known = new Set([...task.session_ids, ...receipt.session_ids]);
    const pending = merged.session_ids.some((id) => !known.has(id)) ? pendingDeviceAliases : 0;
    catalog.db.prepare("UPDATE agent_conversation_deletions SET pending_cloud=? WHERE conversation_id=?")
      .run(pending, task.conversation_id);
  }

  if (outgoingOnly) return true;

  // Check local identities, including older runs. A device can return after an
  // arbitrary absence; the server doesn't keep per-device tasks or cursors.
  const query = catalog.db.prepare(`SELECT c.conversation_id,c.agent_type,c.native_session_id,
      COALESCE(r.originrouter_session_id,'') AS session_id FROM agent_conversations c
      LEFT JOIN agent_runs r USING (conversation_id)
      WHERE (c.conversation_id,COALESCE(r.originrouter_session_id,'')) > (?,?)
      ORDER BY c.conversation_id,session_id LIMIT 200`);
  let afterConversation = "";
  let afterRun = "";
  while (true) {
    const batch = query.all(afterConversation, afterRun);
    if (!batch.length) return true;
    const result = await send({ action: "lookup", identity: batch }, account);
    if (!result.ok) return result.status === 404;
    const matches = result.data.matches;
    if (!Array.isArray(matches) || !matches.every((i) => Number.isInteger(i) && i >= 0 && i < batch.length)) return false;
    for (const id of new Set(matches.map((i) => batch[i].conversation_id))) {
      try {
        deleteLocalAgentConversation(catalog, id, null, { fromLookup: true });
      } catch (error) {
        // An offline run may still be live. The next pass will check it again.
        if (error.code !== "agent_conversation_active" && error.code !== "agent_conversation_not_found") throw error;
      }
    }
    if (batch.length < 200) return true;
    const last = batch.at(-1);
    afterConversation = last.conversation_id;
    afterRun = last.session_id;
  }
}

function delayCloudCheck(catalog, id, now) {
  catalog.db.prepare("UPDATE agent_conversation_deletions SET next_cloud_attempt=? WHERE conversation_id=?")
    .run(now + 60_000, id);
}
