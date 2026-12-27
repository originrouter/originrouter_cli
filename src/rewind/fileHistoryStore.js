import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
import { atomicWriteFileSync } from "../utils/atomicFile.js";
import {
  DEFAULT_REWIND_MAX_FILE_BYTES,
  DEFAULT_REWIND_MAX_TOTAL_BYTES,
  DEFAULT_REWIND_RETENTION_DAYS,
} from "./rewindSettings.js";

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,191}$/;
const MAX_PREVIEW_DIFF_BYTES = 16 * 1024;
const MAX_SHELL_OPS_PER_TURN = 64;

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function safeSessionSegment(sessionId) {
  const s = String(sessionId || "").trim();
  if (!s) throw Object.assign(new Error("session_id required"), { code: "invalid_session_id", statusCode: 400 });
  if (SAFE_SESSION_ID.test(s) && !s.includes("..")) return s;
  return `s_${createHash("sha256").update(s).digest("hex").slice(0, 32)}`;
}

export function isAllowedConversationFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed.endsWith(".jsonl") || !existsSync(trimmed) || isSymlinkPath(trimmed)) {
    return false;
  }
  const realFile = realpathSync(trimmed);
  const allowedRoots = [
    join(homedir(), ".claude", "projects"),
    join(homedir(), ".codex", "sessions"),
    tmpdir(),
  ]
    .filter((r) => existsSync(r))
    .map((r) => realpathSync(r));
  return allowedRoots.some((root) => {
    const rel = relative(root, realFile);
    return rel && !rel.startsWith("..") && !isAbsolute(rel);
  });
}

function resolveCanonicalParent(dirPath) {
  let cursor = resolve(dirPath);
  const tail = [];
  while (!existsSync(cursor)) {
    const up = dirname(cursor);
    if (up === cursor) break;
    tail.unshift(basename(cursor));
    cursor = up;
  }
  let base = cursor;
  try {
    base = realpathSync(cursor);
  } catch {}
  return tail.length ? join(base, ...tail) : base;
}

function resolveCanonicalFile(filePath, workspace) {
  const absolutePath = isAbsolute(filePath);
  if (!absolutePath && !isAbsolute(workspace)) return null;
  const abs = absolutePath ? resolve(filePath) : resolve(workspace, filePath);
  const parent = dirname(abs);
  const name = basename(abs);
  const realParent = resolveCanonicalParent(parent);
  const canonicalPath = join(realParent, name);
  return { canonicalPath, realParent };
}

function isSymlinkPath(filePath) {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function readGitReadOnlyState(workspacePath) {
  const ws = String(workspacePath || "").trim();
  if (!ws || !existsSync(ws)) {
    return { isGitRepo: false, branch: "", headSha: "", mergeInProgress: false, rebaseInProgress: false };
  }
  try {
    const gitDirRaw = execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: ws,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(ws, gitDirRaw);
    let branch = "";
    try {
      branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: ws,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}
    let headSha = "";
    try {
      headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: ws,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}
    const mergeInProgress = existsSync(join(gitDir, "MERGE_HEAD")) || existsSync(join(gitDir, "CHERRY_PICK_HEAD"));
    const rebaseInProgress = existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"));
    return { isGitRepo: true, branch, headSha, mergeInProgress, rebaseInProgress };
  } catch {
    return { isGitRepo: false, branch: "", headSha: "", mergeInProgress: false, rebaseInProgress: false };
  }
}

function computeSimpleLineDiff(beforeText, afterText, maxBytes = MAX_PREVIEW_DIFF_BYTES) {
  const a = String(beforeText || "").split("\n");
  const b = String(afterText || "").split("\n");
  // Quick prefix/suffix trim for readable compact diff snippet
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const lines = [];
  const ctxStart = Math.max(0, start - 2);
  for (let i = ctxStart; i < start; i++) lines.push(`  ${a[i]}`);
  for (let i = start; i <= endA; i++) lines.push(`- ${a[i]}`);
  for (let i = start; i <= endB; i++) lines.push(`+ ${b[i]}`);
  const ctxEnd = Math.min(a.length - 1, endA + 2);
  for (let i = endA + 1; i <= ctxEnd; i++) lines.push(`  ${a[i]}`);
  const joined = lines.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= maxBytes) return joined;
  return joined.slice(0, Math.floor(maxBytes / 2)) + "\n... [diff truncated]";
}

function isLikelyText(buffer) {
  if (!buffer || buffer.length === 0) return true;
  const checkLen = Math.min(buffer.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buffer[i] === 0) return false;
  }
  return true;
}

/**
 * Truncate a Claude Code or Codex JSONL session file cleanly right BEFORE `targetTurnId`
 * (or after the previous turn), preserving valid DAG / ordinal continuity.
 */
export function truncateConversationJsonl({ engine, conversationFile, targetTurnIndex, targetMessageId = null }) {
  if (!conversationFile || !existsSync(conversationFile)) {
    throw Object.assign(new Error("Conversation transcript file not found"), {
      code: "conversation_file_not_found",
      statusCode: 404,
    });
  }
  const rawLines = readFileSync(conversationFile, "utf8").split("\n").filter((line) => line.trim().length > 0);
  const parsed = rawLines.map((line) => JSON.parse(line));

  let cutIndex = parsed.length;
  if (engine === "claude") {
    if (targetMessageId) {
      const idx = parsed.findIndex((o) => o.uuid === targetMessageId || o.messageId === targetMessageId);
      if (idx >= 0) cutIndex = idx;
    } else if (Number.isInteger(targetTurnIndex) && targetTurnIndex >= 0) {
      // Turn N (0-indexed): cut right before the N-th user text turn (after N-1 turn_duration markers)
      if (targetTurnIndex === 0) {
        cutIndex = 0;
      } else {
        let seenTurns = 0;
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i].type === "system" && parsed[i].subtype === "turn_duration") {
            seenTurns += 1;
            if (seenTurns === targetTurnIndex) {
              cutIndex = i + 1;
              break;
            }
          }
        }
      }
    }
  } else if (engine === "codex") {
    if (Number.isInteger(targetTurnIndex) && targetTurnIndex >= 0) {
      if (targetTurnIndex === 0) {
        // Keep session_meta only
        const metaIdx = parsed.findIndex((o) => o.type === "session_meta");
        cutIndex = metaIdx >= 0 ? metaIdx + 1 : 0;
      } else {
        let seenTurns = 0;
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i].type === "event_msg" && parsed[i].payload?.type === "task_complete") {
            seenTurns += 1;
            if (seenTurns === targetTurnIndex) {
              cutIndex = i + 1;
              break;
            }
          }
        }
      }
    }
  } else {
    throw Object.assign(new Error(`Engine ${engine} does not support lossless transcript truncation`), {
      code: "engine_chat_rewind_unsupported",
      statusCode: 400,
    });
  }

  const kept = parsed.slice(0, cutIndex);
  if (engine === "codex") {
    let ordinal = 0;
    for (const obj of kept) {
      if ("ordinal" in obj) obj.ordinal = ordinal++;
    }
  }
  const output = kept.map((obj) => JSON.stringify(obj)).join("\n") + (kept.length ? "\n" : "");
  atomicWriteFileSync(conversationFile, output, { mode: 0o600 });
  return { originalLines: parsed.length, keptLines: kept.length };
}

export class FileHistoryStore {
  constructor({ stateDir, settingsService = null } = {}) {
    if (!stateDir) throw new Error("FileHistoryStore requires stateDir");
    this.stateDir = stateDir;
    this.rootDir = join(stateDir, "file-history");
    this.settingsService = settingsService;
  }

  sessionDir(sessionId) {
    return join(this.rootDir, safeSessionSegment(sessionId));
  }

  manifestPath(sessionId) {
    return join(this.sessionDir(sessionId), "manifest.json");
  }

  blobsDir(sessionId) {
    return join(this.sessionDir(sessionId), "blobs");
  }

  redoDir(sessionId) {
    return join(this.sessionDir(sessionId), "redo_anchors");
  }

  _readManifest(sessionId) {
    const p = this.manifestPath(sessionId);
    if (!existsSync(p)) {
      return {
        version: 1,
        sessionId,
        workspace: "",
        engine: "",
        turns: [],
        redoAnchors: [],
        updatedAt: Date.now(),
      };
    }
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return {
        version: 1,
        sessionId,
        workspace: "",
        engine: "",
        turns: [],
        redoAnchors: [],
        updatedAt: Date.now(),
      };
    }
  }

  _writeManifest(sessionId, manifest) {
    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    manifest.updatedAt = Date.now();
    atomicWriteFileSync(this.manifestPath(sessionId), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  }

  _storeBlob(sessionId, buffer) {
    const hash = sha256Hex(buffer);
    const blobId = `sha256:${hash}`;
    const fileName = `${hash.slice(0, 24)}.gz`;
    const dir = this.blobsDir(sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const full = join(dir, fileName);
    if (!existsSync(full)) {
      atomicWriteFileSync(full, gzipSync(buffer, { level: 6 }), { mode: 0o600 });
    }
    return { blobId, fileName, bytes: buffer.length };
  }

  _readBlob(sessionId, fileName) {
    if (!fileName) return null;
    const full = join(this.blobsDir(sessionId), basename(fileName));
    if (!existsSync(full)) return null;
    return gunzipSync(readFileSync(full));
  }

  _ensureTurn(manifest, { turnId, turnIndex = null, messageId = null, workspace = "", engine = "" }) {
    if (workspace && !manifest.workspace) manifest.workspace = workspace;
    if (engine && !manifest.engine) manifest.engine = engine;
    const id = String(turnId || "").trim();
    let turn = manifest.turns.find((t) => t.turnId === id);
    if (!turn) {
      const git = readGitReadOnlyState(workspace || manifest.workspace);
      turn = {
        turnId: id,
        turnIndex: Number.isInteger(turnIndex) ? turnIndex : manifest.turns.length,
        messageId: messageId || null,
        createdAt: Date.now(),
        gitBranch: git.branch,
        headSha: git.headSha,
        isGitRepo: git.isGitRepo,
        changes: [],
        shellOps: [],
      };
      manifest.turns.push(turn);
    } else {
      if (Number.isInteger(turnIndex) && turn.turnIndex == null) turn.turnIndex = turnIndex;
      if (messageId && !turn.messageId) turn.messageId = messageId;
    }
    return turn;
  }

  /**
   * Capture a single file BEFORE a Write / Edit / apply_patch executes.
   * Enforces write-once semantics per (turnId, canonicalPath).
   */
  captureBeforeWrite({
    sessionId,
    turnId,
    turnIndex = null,
    messageId = null,
    filePath,
    workspace = "",
    engine = "",
    actor = "owner",
    actorLabel = null,
  }) {
    const manifest = this._readManifest(sessionId);
    const workspacePath = workspace || manifest.workspace || "";
    if (this.settingsService && !this.settingsService.isEnabled({ workspacePath, sessionId })) {
      return { recorded: false, reason: "rewind_disabled" };
    }
    const maxFileBytes = this.settingsService?.getConfig()?.maxFileBytes ?? DEFAULT_REWIND_MAX_FILE_BYTES;
    const file = resolveCanonicalFile(filePath, workspacePath);
    if (!file) return { recorded: false, reason: "workspace_unavailable" };
    const { canonicalPath, realParent } = file;
    const turn = this._ensureTurn(manifest, { turnId, turnIndex, messageId, workspace: workspacePath, engine });

    // WRITE-ONCE INVARIANT: if this file was already captured in this turn, keep original pre-turn state!
    const existing = turn.changes.find((c) => c.path === canonicalPath);
    if (existing) {
      if (actor === "teammate" && existing.actor === "owner") {
        existing.actor = "teammate";
        existing.actorLabel = actorLabel || existing.actorLabel;
        this._writeManifest(sessionId, manifest);
      }
      return { recorded: true, deduplicated: true, path: canonicalPath };
    }

    if (isSymlinkPath(canonicalPath)) {
      turn.changes.push({
        path: canonicalPath,
        realParentDir: realParent,
        existedBefore: true,
        beforeBlob: null,
        beforeBlobFile: null,
        afterSha256: null,
        actor,
        actorLabel,
        skippedReason: "symlink_skipped",
      });
      this._writeManifest(sessionId, manifest);
      return { recorded: false, reason: "symlink_skipped" };
    }

    const exists = existsSync(canonicalPath);
    if (!exists) {
      turn.changes.push({
        path: canonicalPath,
        realParentDir: realParent,
        existedBefore: false,
        beforeBlob: null,
        beforeBlobFile: null,
        afterSha256: null,
        actor,
        actorLabel,
        skippedReason: null,
      });
      this._writeManifest(sessionId, manifest);
      return { recorded: true, existedBefore: false, path: canonicalPath };
    }

    const st = statSync(canonicalPath);
    if (!st.isFile()) {
      return { recorded: false, reason: "not_regular_file" };
    }
    if (st.size > maxFileBytes) {
      turn.changes.push({
        path: canonicalPath,
        realParentDir: realParent,
        existedBefore: true,
        beforeBlob: null,
        beforeBlobFile: null,
        afterSha256: null,
        actor,
        actorLabel,
        skippedReason: `file_too_large:${st.size}`,
      });
      this._writeManifest(sessionId, manifest);
      return { recorded: false, reason: "file_too_large" };
    }

    const content = readFileSync(canonicalPath);
    const { blobId, fileName } = this._storeBlob(sessionId, content);
    turn.changes.push({
      path: canonicalPath,
      realParentDir: realParent,
      existedBefore: true,
      beforeBlob: blobId,
      beforeBlobFile: fileName,
      afterSha256: null,
      actor,
      actorLabel,
      skippedReason: null,
    });
    this._writeManifest(sessionId, manifest);
    return { recorded: true, existedBefore: true, blobId, path: canonicalPath };
  }

  /**
   * Update `afterSha256` after a file-mutating tool completes so external edits can be detected before rewind.
   */
  recordAfterWrite({ sessionId, turnId, filePath, workspace = "" }) {
    const manifest = this._readManifest(sessionId);
    const turn = manifest.turns.find((t) => t.turnId === String(turnId || "").trim());
    if (!turn) return false;
    const file = resolveCanonicalFile(filePath, workspace || manifest.workspace || "");
    if (!file) return false;
    const { canonicalPath } = file;
    const entry = turn.changes.find((c) => c.path === canonicalPath);
    if (!entry || entry.skippedReason) return false;
    if (existsSync(canonicalPath) && !isSymlinkPath(canonicalPath)) {
      const content = readFileSync(canonicalPath);
      entry.afterSha256 = `sha256:${sha256Hex(content)}`;
    } else {
      entry.afterSha256 = "deleted";
    }
    this._writeManifest(sessionId, manifest);
    return true;
  }

  /**
   * Log shell/Bash commands executed in a turn so Rewind Preview can transparently warn about external side effects.
   */
  recordShellOp({ sessionId, turnId, turnIndex = null, command, cwd = "", workspace = "", engine = "" }) {
    if (this.settingsService && !this.settingsService.isEnabled({ workspacePath: workspace, sessionId })) {
      return false;
    }
    const manifest = this._readManifest(sessionId);
    const turn = this._ensureTurn(manifest, { turnId, turnIndex, workspace, engine });
    if (turn.shellOps.length < MAX_SHELL_OPS_PER_TURN) {
      turn.shellOps.push({
        command: String(command || "").slice(0, 500),
        cwd: String(cwd || ""),
        at: Date.now(),
      });
      this._writeManifest(sessionId, manifest);
    }
    return true;
  }

  getStatus(sessionId) {
    const manifest = this._readManifest(sessionId);
    const enabled = this.settingsService
      ? this.settingsService.isEnabled({ workspacePath: manifest.workspace, sessionId })
      : true;
    return {
      sessionId,
      enabled,
      engine: manifest.engine,
      workspace: manifest.workspace,
      turns: manifest.turns.map((t) => ({
        turnId: t.turnId,
        turnIndex: t.turnIndex,
        messageId: t.messageId,
        createdAt: t.createdAt,
        gitBranch: t.gitBranch,
        headSha: t.headSha,
        fileCount: t.changes.filter((c) => !c.skippedReason).length,
        skippedCount: t.changes.filter((c) => Boolean(c.skippedReason)).length,
        shellOpCount: t.shellOps.length,
        hasTeammateEdits: t.changes.some((c) => c.actor === "teammate"),
      })),
      redoAnchors: (manifest.redoAnchors || []).map((a) => ({
        anchorId: a.anchorId,
        createdAt: a.createdAt,
        fromTurnId: a.fromTurnId,
        targetTurnId: a.targetTurnId,
        mode: a.mode,
        fileCount: a.files?.length || 0,
      })),
    };
  }

  /**
   * Collect net reverse file restoration plan from latest turn back to (and including) `targetTurnId`.
   * Rewinding "before targetTurnId" undoes targetTurnId and every turn after it.
   */
  _computePlan(manifest, targetTurnId) {
    const idx = manifest.turns.findIndex((t) => t.turnId === targetTurnId);
    if (idx < 0) {
      throw Object.assign(new Error(`Turn ${targetTurnId} has no recorded checkpoint`), {
        code: "rewind_turn_not_found",
        statusCode: 404,
      });
    }
    const targetTurn = manifest.turns[idx];
    const turnsToUndo = manifest.turns.slice(idx); // chronological from targetTurn..latest

    // For each file path touched in turnsToUndo:
    //  - target state to restore = FIRST change record's pre-state in turnsToUndo (earliest before_blob)
    //  - expected current disk sha = LAST change record's afterSha256 in turnsToUndo
    const fileMap = new Map();
    const skippedFiles = [];
    const shellOps = [];
    const teammateActors = new Set();

    for (const turn of turnsToUndo) {
      for (const op of turn.shellOps || []) {
        shellOps.push({ turnId: turn.turnId, ...op });
      }
      for (const ch of turn.changes || []) {
        if (ch.actor === "teammate") teammateActors.add(ch.actorLabel || "teammate");
        if (ch.skippedReason) {
          skippedFiles.push({ path: ch.path, reason: ch.skippedReason, turnId: turn.turnId });
          continue;
        }
        if (!fileMap.has(ch.path)) {
          fileMap.set(ch.path, {
            path: ch.path,
            realParentDir: ch.realParentDir,
            existedBefore: ch.existedBefore,
            beforeBlob: ch.beforeBlob,
            beforeBlobFile: ch.beforeBlobFile,
            expectedAfterSha256: ch.afterSha256,
            actors: new Set([ch.actorLabel || ch.actor]),
          });
        } else {
          const item = fileMap.get(ch.path);
          item.expectedAfterSha256 = ch.afterSha256;
          item.actors.add(ch.actorLabel || ch.actor);
        }
      }
    }

    return { targetTurn, targetIndex: idx, turnsToUndo, fileMap, skippedFiles, shellOps, teammateActors: [...teammateActors] };
  }

  /**
   * 1-second safe preview before any disk mutation.
   */
  previewRewind({ sessionId, targetTurnId, workspace = "", actor = "owner", conversationFile = undefined }) {
    if (actor !== "owner") {
      throw Object.assign(new Error("Only the session owner may rewind"), {
        code: "owner_only_rewind",
        statusCode: 403,
      });
    }
    const manifest = this._readManifest(sessionId);
    const ws = workspace || manifest.workspace;
    const { targetTurn, fileMap, skippedFiles, shellOps, teammateActors } = this._computePlan(manifest, targetTurnId);
    const currentGit = readGitReadOnlyState(ws);

    const blockers = [];
    const warnings = [];
    if (currentGit.mergeInProgress || currentGit.rebaseInProgress) {
      blockers.push({
        code: "git_merge_in_progress",
        message: "Repository has an active Git merge/rebase in progress; finish or abort it before restoring files.",
      });
    }
    if (targetTurn.isGitRepo && currentGit.isGitRepo && targetTurn.gitBranch && currentGit.branch && targetTurn.gitBranch !== currentGit.branch) {
      blockers.push({
        code: "git_branch_mismatch",
        expectedBranch: targetTurn.gitBranch,
        currentBranch: currentGit.branch,
        message: `Checkpoint was recorded on branch '${targetTurn.gitBranch}', but repository is now on '${currentGit.branch}'.`,
      });
    }
    if (targetTurn.isGitRepo && currentGit.isGitRepo && targetTurn.headSha && currentGit.headSha && targetTurn.headSha !== currentGit.headSha) {
      warnings.push({
        code: "git_commits_after_turn",
        checkpointHead: targetTurn.headSha,
        currentHead: currentGit.headSha,
        message: "New Git commits were created after this turn. Rewinding restores workspace files only and will NOT alter Git commit history.",
      });
    }
    if (shellOps.length > 0) {
      warnings.push({
        code: "bash_side_effects_present",
        count: shellOps.length,
        message: `${shellOps.length} shell command(s) ran after this turn; external side effects cannot be automatically undone.`,
      });
    }

    const files = [];
    for (const item of fileMap.values()) {
      const diskExists = existsSync(item.path);
      const diskBuf = diskExists && !isSymlinkPath(item.path) ? readFileSync(item.path) : null;
      const currentSha = diskBuf ? `sha256:${sha256Hex(diskBuf)}` : "deleted";
      const externalConflict = Boolean(item.expectedAfterSha256 && currentSha !== item.expectedAfterSha256);

      const beforeBuf = item.existedBefore ? this._readBlob(sessionId, item.beforeBlobFile) : null;
      let diffPreview = null;
      if (isLikelyText(diskBuf) && isLikelyText(beforeBuf)) {
        diffPreview = computeSimpleLineDiff(
          diskBuf ? diskBuf.toString("utf8") : "",
          beforeBuf ? beforeBuf.toString("utf8") : "",
        );
      }

      const relPath = ws && item.path.startsWith(ws) ? relative(ws, item.path) : item.path;
      files.push({
        path: item.path,
        displayPath: relPath || item.path,
        outsideWorkspace: Boolean(ws && !item.path.startsWith(ws)),
        action: item.existedBefore ? "restore" : "delete_created",
        externalConflict,
        conflictMessage: externalConflict
          ? "File was modified externally after agent write (manual edit or shell command)."
          : null,
        actors: [...item.actors],
        diffPreview,
      });
    }

    const chatEngineSupported = ["claude", "codex"].includes(manifest.engine);
    // When the caller has resolved the session's native transcript path, the
    // preview must tell the truth about whether chat truncation can actually
    // happen; an unresolved or non-whitelisted file means code-only rewind.
    const hasResolvedTranscript = conversationFile === undefined
      ? null
      : Boolean(conversationFile && isAllowedConversationFile(conversationFile));
    const supportsChatRewind = chatEngineSupported
      && (hasResolvedTranscript === null || hasResolvedTranscript);

    return {
      sessionId,
      targetTurnId,
      engine: manifest.engine,
      supportsChatRewind,
      canRestoreFiles: blockers.length === 0,
      blockers,
      warnings,
      files,
      skippedFiles,
      shellOps,
      teammateActors,
    };
  }

  /**
   * Execute rewind atomically with automatic Redo Anchor creation & live-process clean stop.
   */
  async executeRewind({
    sessionId,
    targetTurnId,
    mode = "code_and_chat", // "code_and_chat" | "code_only" | "chat_only"
    workspace = "",
    conflictResolutions = {}, // { [absPath]: "keep_current" | "overwrite" }
    conversationFile = null,
    stopLiveSession = null,
    actor = "owner",
  }) {
    if (actor !== "owner") {
      throw Object.assign(new Error("Only the session owner may rewind"), {
        code: "owner_only_rewind",
        statusCode: 403,
      });
    }
    if (!["code_and_chat", "code_only", "chat_only"].includes(mode)) {
      throw Object.assign(new Error("Invalid rewind mode"), { code: "invalid_rewind_mode", statusCode: 400 });
    }

    const preview = this.previewRewind({ sessionId, targetTurnId, workspace, actor });
    const restoreFiles = mode === "code_and_chat" || mode === "code_only";
    const restoreChat = mode === "code_and_chat" || mode === "chat_only";

    if (restoreFiles && !preview.canRestoreFiles) {
      throw Object.assign(new Error(preview.blockers[0]?.message || "Rewind blocked by Git state"), {
        code: preview.blockers[0]?.code || "rewind_blocked",
        statusCode: 409,
        blockers: preview.blockers,
      });
    }

    // Refuse silent overwrite of externally modified files unless caller explicitly resolved each conflict
    if (restoreFiles) {
      const unresolved = preview.files.filter((f) => f.externalConflict && !conflictResolutions[f.path]);
      if (unresolved.length > 0) {
        throw Object.assign(new Error("Unresolved external file conflicts"), {
          code: "external_conflict_resolution_required",
          statusCode: 409,
          conflicts: unresolved.map((f) => f.path),
        });
      }
    }

    const manifest = this._readManifest(sessionId);
    const { targetTurn, targetIndex, fileMap } = this._computePlan(manifest, targetTurnId);

    // If truncating conversation JSONL, cleanly stop live child process FIRST!
    if (restoreChat && conversationFile && ["claude", "codex"].includes(manifest.engine)) {
      if (typeof stopLiveSession === "function") {
        await stopLiveSession();
      }
    }

    // Create Redo Anchor BEFORE mutating disk or JSONL
    const anchorId = `redo_${Date.now()}_${randomBytes(4).toString("hex")}`;
    const anchorFiles = [];
    if (restoreFiles) {
      for (const item of fileMap.values()) {
        const resolution = conflictResolutions[item.path];
        if (resolution === "keep_current") continue;
        const diskExists = existsSync(item.path) && !isSymlinkPath(item.path);
        let currentBlobFile = null;
        if (diskExists) {
          currentBlobFile = this._storeBlob(sessionId, readFileSync(item.path)).fileName;
        }
        anchorFiles.push({
          path: item.path,
          realParentDir: item.realParentDir,
          existedAtAnchor: diskExists,
          blobFile: currentBlobFile,
        });
      }
    }

    let anchorConversationBackup = null;
    if (restoreChat && conversationFile && existsSync(conversationFile)) {
      const redoRoot = this.redoDir(sessionId);
      mkdirSync(redoRoot, { recursive: true, mode: 0o700 });
      const backupFile = join(redoRoot, `${anchorId}.jsonl.gz`);
      atomicWriteFileSync(backupFile, gzipSync(readFileSync(conversationFile), { level: 6 }), { mode: 0o600 });
      anchorConversationBackup = { originalPath: conversationFile, backupFile };
    }

    // Perform file restorations
    const restoredPaths = [];
    const deletedPaths = [];
    const keptConflictPaths = [];

    if (restoreFiles) {
      for (const item of fileMap.values()) {
        if (conflictResolutions[item.path] === "keep_current") {
          keptConflictPaths.push(item.path);
          continue;
        }
        // Symlink escape guard: verify parent dir still resolves to expected realParentDir
        const parent = dirname(item.path);
        if (existsSync(parent)) {
          const actualParent = realpathSync(parent);
          if (item.realParentDir && actualParent !== item.realParentDir) {
            throw Object.assign(new Error(`Parent directory shifted (symlink guard): ${item.path}`), {
              code: "symlink_parent_mismatch",
              statusCode: 403,
            });
          }
        }
        if (isSymlinkPath(item.path)) continue;

        if (!item.existedBefore) {
          if (existsSync(item.path)) {
            unlinkSync(item.path);
            deletedPaths.push(item.path);
            // Clean up empty parent directories strictly within workspace
            const wsRoot = workspace || manifest.workspace;
            const resolvedWs = wsRoot && existsSync(wsRoot) ? realpathSync(wsRoot) : wsRoot;
            let p = dirname(item.path);
            while (resolvedWs && p !== resolvedWs && existsSync(p)) {
              const relFromWs = relative(resolvedWs, p);
              if (!relFromWs || relFromWs.startsWith("..") || isAbsolute(relFromWs)) break;
              try {
                rmdirSync(p);
                p = dirname(p);
              } catch {
                break;
              }
            }
          }
        } else {
          const buf = this._readBlob(sessionId, item.beforeBlobFile);
          if (buf != null) {
            mkdirSync(dirname(item.path), { recursive: true });
            atomicWriteFileSync(item.path, buf);
            restoredPaths.push(item.path);
          }
        }
      }
    }

    // Perform conversation JSONL truncation (Claude / Codex) with strict path containment
    let chatResult = null;
    if (restoreChat) {
      if (["claude", "codex"].includes(manifest.engine) && conversationFile) {
        if (!isAllowedConversationFile(conversationFile)) {
          throw Object.assign(new Error("Conversation file path is outside allowed session directories"), {
            code: "invalid_conversation_file",
            statusCode: 400,
          });
        }
        chatResult = truncateConversationJsonl({
          engine: manifest.engine,
          conversationFile,
          targetTurnIndex: targetTurn.turnIndex,
          targetMessageId: targetTurn.messageId,
        });
      } else {
        chatResult = { unsupported: true, engine: manifest.engine };
      }
    }

    // Persist Redo Anchor and trim manifest turns if chat was also rewound
    const preRewindTurns = manifest.turns.slice();
    manifest.redoAnchors = (manifest.redoAnchors || []).slice(-4);
    manifest.redoAnchors.push({
      anchorId,
      createdAt: Date.now(),
      fromTurnId: manifest.turns[manifest.turns.length - 1]?.turnId || null,
      targetTurnId,
      mode,
      files: anchorFiles,
      conversationBackup: anchorConversationBackup,
      turnsSnapshot: preRewindTurns,
    });
    if (restoreFiles || restoreChat) {
      manifest.turns = manifest.turns.slice(0, targetIndex);
    }
    this._writeManifest(sessionId, manifest);

    return {
      ok: true,
      anchorId,
      mode,
      targetTurnId,
      restoredPaths,
      deletedPaths,
      keptConflictPaths,
      chatResult,
    };
  }

  /**
   * One-click Redo: restores BOTH disk files AND conversation JSONL from the auto-saved Redo Anchor.
   */
  async executeRedo({ sessionId, anchorId, stopLiveSession = null, actor = "owner" }) {
    if (actor !== "owner") {
      throw Object.assign(new Error("Only the session owner may redo"), {
        code: "owner_only_rewind",
        statusCode: 403,
      });
    }
    const manifest = this._readManifest(sessionId);
    const idx = (manifest.redoAnchors || []).findIndex((a) => a.anchorId === anchorId);
    if (idx < 0) {
      throw Object.assign(new Error("Redo anchor not found"), { code: "redo_anchor_not_found", statusCode: 404 });
    }
    const anchor = manifest.redoAnchors[idx];

    if (anchor.conversationBackup && typeof stopLiveSession === "function") {
      await stopLiveSession();
    }

    const restoredPaths = [];
    const deletedPaths = [];
    for (const f of anchor.files || []) {
      if (isSymlinkPath(f.path)) continue;
      if (f.realParentDir && resolveCanonicalParent(dirname(f.path)) !== f.realParentDir) continue;
      if (!f.existedAtAnchor) {
        if (existsSync(f.path) && !isSymlinkPath(f.path)) {
          unlinkSync(f.path);
          deletedPaths.push(f.path);
        }
      } else {
        const buf = this._readBlob(sessionId, f.blobFile);
        if (buf != null) {
          mkdirSync(dirname(f.path), { recursive: true });
          atomicWriteFileSync(f.path, buf);
          restoredPaths.push(f.path);
        }
      }
    }

    let chatRestored = false;
    if (anchor.conversationBackup?.backupFile && existsSync(anchor.conversationBackup.backupFile)) {
      const raw = gunzipSync(readFileSync(anchor.conversationBackup.backupFile));
      atomicWriteFileSync(anchor.conversationBackup.originalPath, raw, { mode: 0o600 });
      chatRestored = true;
    }

    if (Array.isArray(anchor.turnsSnapshot)) {
      manifest.turns = anchor.turnsSnapshot;
    }
    manifest.redoAnchors.splice(idx, 1);
    this._writeManifest(sessionId, manifest);

    return { ok: true, anchorId, restoredPaths, deletedPaths, chatRestored };
  }

  /**
   * Enforce disk quota & retention days via LRU eviction (never evicts active sessions).
   */
  enforceQuotaLru({
    maxTotalBytes = this.settingsService?.getConfig()?.maxTotalBytes ?? DEFAULT_REWIND_MAX_TOTAL_BYTES,
    retentionDays = this.settingsService?.getConfig()?.retentionDays ?? DEFAULT_REWIND_RETENTION_DAYS,
    activeSessionIds = new Set(),
    now = Date.now(),
  } = {}) {
    if (!existsSync(this.rootDir)) return { evicted: [], totalBytesAfter: 0 };
    const activeSegments = new Set([...activeSessionIds].map(safeSessionSegment));
    const entries = [];
    const dirSize = (dir) => {
      let total = 0;
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, item.name);
        if (item.isDirectory()) total += dirSize(full);
        else if (item.isFile()) total += statSync(full).size;
      }
      return total;
    };

    for (const item of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const full = join(this.rootDir, item.name);
      const mPath = join(full, "manifest.json");
      let updatedAt = statSync(full).mtimeMs;
      if (existsSync(mPath)) {
        try {
          updatedAt = JSON.parse(readFileSync(mPath, "utf8")).updatedAt || updatedAt;
        } catch {}
      }
      entries.push({ segment: item.name, full, updatedAt, bytes: dirSize(full) });
    }

    entries.sort((a, b) => a.updatedAt - b.updatedAt); // oldest first
    const cutoff = now - retentionDays * 86400 * 1000;
    const evicted = [];
    let totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);

    for (const e of entries) {
      if (activeSegments.has(e.segment)) continue;
      if (e.updatedAt < cutoff || totalBytes > maxTotalBytes) {
        rmSync(e.full, { recursive: true, force: true });
        totalBytes -= e.bytes;
        evicted.push(e.segment);
      }
    }
    return { evicted, totalBytesAfter: Math.max(0, totalBytes) };
  }
}
