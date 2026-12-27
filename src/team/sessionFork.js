import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeRepoFingerprint } from './repoFingerprint.js';
import { loadWorkspaceEnvSecrets, redactSecretsInText } from './secretRedactor.js';

const FORK_BUNDLE_SIGN_DOMAIN = Buffer.from('originrouter/team-session-fork/v1\n', 'utf8');
const FORK_CEK_WRAP_INFO = Buffer.from('originrouter/team-session-fork/cek-wrap/v1', 'utf8');
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const HIGH_CONTEXT_TOKEN_WARNING = 120_000;

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

function x25519PublicKeyFromRaw(rawOrB64) {
  if (typeof rawOrB64 === 'object' && rawOrB64?.type === 'public') return rawOrB64;
  const raw = Buffer.isBuffer(rawOrB64) ? rawOrB64 : b64urlDecode(rawOrB64);
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function ed25519PublicKeyFromRaw(rawOrB64) {
  if (typeof rawOrB64 === 'object' && rawOrB64?.type === 'public') return rawOrB64;
  const raw = Buffer.isBuffer(rawOrB64) ? rawOrB64 : b64urlDecode(rawOrB64);
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function encodeClaudeProjectDirName(absPath) {
  return String(absPath).replace(/[^a-zA-Z0-9-]/g, '-');
}

function canonicalRealPath(targetPath) {
  const abs = path.resolve(targetPath);
  return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
}

function replaceAllCaseInsensitive(str, needle, replacement) {
  if (!needle) return str;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return str.replace(new RegExp(escaped, 'gi'), replacement);
}

function deepTransformStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => deepTransformStrings(item, fn));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepTransformStrings(v, fn);
    }
    return out;
  }
  return value;
}

function isPathInsideAnyRoot(targetPath, roots) {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  try {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return false;
    const realTarget = fs.realpathSync(targetPath);
    return roots.some((root) => {
      if (!root || !fs.existsSync(root)) return false;
      const realRoot = fs.realpathSync(root);
      const rel = path.relative(realRoot, realTarget);
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  } catch {
    return false;
  }
}

/**
 * Rewrite local absolute workspace paths to portable `$REPO` placeholders (export)
 * or from `$REPO` back to target OS paths (import), handling macOS `/private/tmp`
 * symlinks and Windows backslashes cleanly.
 */
export function sanitizePathsToPortable(text, sourceWorkspaceDir) {
  let out = String(text ?? '');
  const rawInput = String(sourceWorkspaceDir || '').replace(/[\\/]+$/, '');
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(rawInput);
  const resolved = isWinAbs ? rawInput : canonicalRealPath(rawInput);
  const rawResolved = isWinAbs ? rawInput : path.resolve(rawInput);
  const baseVariants = [
    rawInput,
    resolved,
    rawResolved,
    rawInput.replace(/\\/g, '/'),
    resolved.replace(/\\/g, '/'),
    rawResolved.replace(/\\/g, '/'),
    resolved.replace(/^\/private(?=\/(?:tmp|var)\b)/, ''),
  ].filter(Boolean);
  const candidates = Array.from(
    new Set([
      ...baseVariants,
      // Also match JSON-escaped backslashes inside serialized JSONL strings
      ...baseVariants.map((v) => v.replace(/\\/g, '\\\\')),
    ])
  ).sort((a, b) => b.length - a.length);

  for (const prefix of candidates) {
    out = replaceAllCaseInsensitive(out, prefix, '$REPO');
  }
  return out;
}

export function materializePortablePaths(text, targetWorkspaceDir) {
  const resolvedTarget = canonicalRealPath(targetWorkspaceDir);
  return String(text ?? '').replace(/\$REPO([\\/][^\s"'`<>]*)?/g, (match, rel = '') => {
    if (!rel) return resolvedTarget;
    const normalizedRel = rel.replace(/[\\/]+/g, path.sep);
    return `${resolvedTarget}${normalizedRel}`;
  });
}

function stripThinkingAndBillingFromRecord(engine, rec) {
  const clone = structuredClone(rec);
  delete clone.costUSD;
  delete clone.billing;
  delete clone.requestId;

  if (engine === 'claude') {
    if (clone.message && Array.isArray(clone.message.content)) {
      clone.message.content = clone.message.content.filter(
        (block) =>
          block &&
          block.type !== 'thinking' &&
          block.type !== 'redacted_thinking'
      );
    }
  } else if (engine === 'codex') {
    if (clone.payload && typeof clone.payload === 'object') {
      delete clone.payload.encrypted_content;
      delete clone.payload.reasoning_encrypted_content;
    }
    delete clone.encrypted_content;
    if (clone.type === 'response_item' && clone.payload?.type === 'reasoning') {
      return null;
    }
  }
  return clone;
}

function handleAttachmentsInRecord(
  rec,
  { attachmentsMode, collectedAttachments, allowedAttachmentRoots = [] }
) {
  const attachmentRe = /\[OriginRouter Attachment:\s*([^\]]+)\]/g;
  return deepTransformStrings(rec, (str) => {
    if (!str.includes('[OriginRouter Attachment:')) return str;
    return str.replace(attachmentRe, (fullMatch, rawGroup) => {
      const rawPath = String(rawGroup || '').trim();
      if (
        attachmentsMode === 'bundle' &&
        isPathInsideAnyRoot(rawPath, allowedAttachmentRoots)
      ) {
        try {
          const stat = fs.statSync(rawPath);
          if (stat.isFile() && stat.size <= 5 * 1024 * 1024) {
            const safeBase = path.basename(rawPath).replace(/[^A-Za-z0-9._-]/g, '_');
            const id = `att_${collectedAttachments.length + 1}_${safeBase}`;
            collectedAttachments.push({
              id,
              filename: safeBase,
              dataBase64: fs.readFileSync(rawPath).toString('base64'),
            });
            return `[OriginRouter Attachment: $FORK_ATTACHMENTS/${id}]`;
          }
        } catch {
          // fall through to strip
        }
      }
      return `[OriginRouter Attachment stripped: ${path.basename(rawPath)}]`;
    });
  });
}

function sliceRecords(engine, records, { forkMode = 'full', maxTurn = null }) {
  let working = records;

  if (engine === 'claude' && forkMode === 'latest_compact') {
    let lastCompactIdx = -1;
    for (let i = 0; i < working.length; i += 1) {
      if (working[i]?.subtype === 'compact_boundary') {
        lastCompactIdx = i;
      }
    }
    if (lastCompactIdx > 0) {
      working = working.slice(lastCompactIdx);
    }
  }

  if (forkMode === 'turn_slice' && Number.isInteger(maxTurn) && maxTurn > 0) {
    let seenUserTurns = 0;
    const sliced = [];
    for (const rec of working) {
      const isUserTurn =
        (engine === 'claude' &&
          rec?.type === 'user' &&
          (typeof rec?.message?.content === 'string' ||
            (Array.isArray(rec?.message?.content) &&
              rec.message.content.some((b) => b?.type !== 'tool_result')))) ||
        (engine === 'codex' &&
          rec?.type === 'response_item' &&
          rec?.payload?.role === 'user');
      if (isUserTurn) {
        if (seenUserTurns >= maxTurn) break;
        seenUserTurns += 1;
      }
      sliced.push(rec);
    }
    working = sliced;
  }

  return working;
}

function reconnectClaudeParentDag(records) {
  let prevUuid = null;
  for (const rec of records) {
    if (rec && typeof rec === 'object' && 'uuid' in rec) {
      if (rec.parentUuid && prevUuid && !records.some((r) => r?.uuid === rec.parentUuid)) {
        rec.parentUuid = prevUuid;
      }
      prevUuid = rec.uuid;
    }
  }
  return records;
}

function captureDirtyPatch(workspaceDir) {
  try {
    const diff = execFileSync('git', ['diff', 'HEAD'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: MAX_PATCH_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    if (!diff.trim()) return '';
    return Buffer.byteLength(diff, 'utf8') <= MAX_PATCH_BYTES ? diff : '';
  } catch {
    return '';
  }
}

/**
 * Wrap a 32-byte CEK for a single recipient device using ephemeral X25519 + HKDF + ChaCha20-Poly1305.
 */
export function wrapCekForDevice(cek, recipientDevice) {
  const { publicKey: ephPub, privateKey: ephPriv } = crypto.generateKeyPairSync('x25519');
  const recipientPub = x25519PublicKeyFromRaw(recipientDevice.dhPublicKey || recipientDevice.dh_public_key);
  const sharedSecret = crypto.diffieHellman({
    privateKey: ephPriv,
    publicKey: recipientPub,
  });
  const kek = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), FORK_CEK_WRAP_INFO, 32)
  );
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('chacha20-poly1305', kek, nonce, { authTagLength: 16 });
  const ct = Buffer.concat([cipher.update(cek), cipher.final(), cipher.getAuthTag()]);
  const ephPubRaw = ephPub.export({ format: 'der', type: 'spki' }).subarray(-32);

  return {
    user_id: Number(recipientDevice.userId ?? recipientDevice.user_id),
    device_id: String(recipientDevice.deviceId ?? recipientDevice.device_id),
    key_id: String(recipientDevice.keyId ?? recipientDevice.key_id),
    ephemeral_public_key: b64urlEncode(ephPubRaw),
    nonce: b64urlEncode(nonce),
    ciphertext: b64urlEncode(ct),
  };
}

export function unwrapCekForDevice(wrappedEntry, localX25519PrivateKey) {
  const ephPub = x25519PublicKeyFromRaw(wrappedEntry.ephemeral_public_key);
  const sharedSecret = crypto.diffieHellman({
    privateKey: localX25519PrivateKey,
    publicKey: ephPub,
  });
  const kek = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), FORK_CEK_WRAP_INFO, 32)
  );
  const nonce = b64urlDecode(wrappedEntry.nonce);
  const combined = b64urlDecode(wrappedEntry.ciphertext);
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', kek, nonce, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Export a Claude Code or Codex JSONL session into an encrypted multi-device
 * Envelope E2EE Team Session Fork bundle.
 */
export function exportSessionFork({
  engine,
  sessionFilePath,
  workspaceDir,
  title = '',
  forkMode = 'full',
  maxTurn = null,
  attachmentsMode = 'strip',
  allowedAttachmentRoots = null,
  includeDirtyPatch = false,
  recipientDevices = [],
  senderDeviceId,
  senderKeyId,
  senderSignPrivateKey,
}) {
  if (engine !== 'claude' && engine !== 'codex') {
    const err = new Error(`Session Fork is not supported for engine "${engine}" (binary database).`);
    err.code = 'unsupported_engine_binary_db';
    throw err;
  }
  if (!fs.existsSync(sessionFilePath)) {
    const err = new Error(`Session file not found: ${sessionFilePath}`);
    err.code = 'session_file_not_found';
    throw err;
  }
  if (!Array.isArray(recipientDevices) || recipientDevices.length === 0) {
    const err = new Error('At least one trusted recipient device is required to seal a Session Fork.');
    err.code = 'recipient_devices_required';
    throw err;
  }

  const resolvedWorkspace = canonicalRealPath(workspaceDir);
  const repoInfo = computeRepoFingerprint(resolvedWorkspace);
  const envSecrets = loadWorkspaceEnvSecrets(resolvedWorkspace);

  const rawLines = fs.readFileSync(sessionFilePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const parsed = [];
  for (const line of rawLines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // skip malformed trailing line
    }
  }

  const sliced = sliceRecords(engine, parsed, { forkMode, maxTurn });
  const collectedAttachments = [];
  let totalRedacted = 0;
  const redactedCategories = new Set();
  const cleaned = [];

  const effectiveAttachmentRoots = Array.isArray(allowedAttachmentRoots)
    ? allowedAttachmentRoots
    : [
        path.join(os.homedir(), '.originrouter', 'attachments'),
        path.join(resolvedWorkspace, '.originrouter', 'attachments'),
      ];

  for (const rec of sliced) {
    const stripped = stripThinkingAndBillingFromRecord(engine, rec);
    if (!stripped) continue;
    const withAtt = handleAttachmentsInRecord(stripped, {
      attachmentsMode,
      collectedAttachments,
      allowedAttachmentRoots: effectiveAttachmentRoots,
    });
    const sanitizedObj = deepTransformStrings(withAtt, (s) => {
      const portable = sanitizePathsToPortable(s, resolvedWorkspace);
      const { text, redactedCount, categories } = redactSecretsInText(portable, envSecrets);
      totalRedacted += redactedCount;
      for (const c of categories) redactedCategories.add(c);
      return text;
    });
    cleaned.push(sanitizedObj);
  }

  const finalRecords = engine === 'claude' ? reconnectClaudeParentDag(cleaned) : cleaned;
  const jsonlPayload = finalRecords.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const estimatedContextTokens = Math.ceil(Buffer.byteLength(jsonlPayload, 'utf8') / 4);

  let dirtyPatch = '';
  if (includeDirtyPatch) {
    const rawPatch = captureDirtyPatch(resolvedWorkspace);
    if (rawPatch) {
      const patchRedacted = redactSecretsInText(rawPatch, envSecrets);
      dirtyPatch = patchRedacted.text;
      totalRedacted += patchRedacted.redactedCount;
    }
  }

  const normalizedAttachmentsMode =
    collectedAttachments.length > 0
      ? 'bundled'
      : attachmentsMode === 'strip'
        ? 'stripped'
        : 'none';

  const bundleObject = {
    schema_version: 1,
    engine,
    repo_fingerprint: repoInfo.repoFingerprint,
    source_branch: repoInfo.branch,
    title: title || path.basename(sessionFilePath, '.jsonl'),
    fork_mode: forkMode,
    attachments_mode: normalizedAttachmentsMode,
    jsonl: jsonlPayload,
    attachments: collectedAttachments,
    dirty_patch: dirtyPatch,
  };

  const plaintextGzipped = zlib.gzipSync(Buffer.from(JSON.stringify(bundleObject), 'utf8'));
  const cek = crypto.randomBytes(32);
  const bundleNonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('chacha20-poly1305', cek, bundleNonce, { authTagLength: 16 });
  const encryptedBundle = Buffer.concat([
    cipher.update(plaintextGzipped),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const encryptedSha256 = crypto.createHash('sha256').update(encryptedBundle).digest('hex');

  const wrappedKeys = recipientDevices.map((dev) => wrapCekForDevice(cek, dev));
  const signature = senderSignPrivateKey
    ? b64urlEncode(
        crypto.sign(
          null,
          Buffer.concat([FORK_BUNDLE_SIGN_DOMAIN, Buffer.from(encryptedSha256, 'utf8')]),
          senderSignPrivateKey
        )
      )
    : '';

  const turnCount = finalRecords.filter((r) =>
    engine === 'claude'
      ? r?.type === 'user' &&
        (typeof r?.message?.content === 'string' ||
          (Array.isArray(r?.message?.content) &&
            r.message.content.some((b) => b?.type !== 'tool_result')))
      : r?.type === 'response_item' && r?.payload?.role === 'user'
  ).length;

  return {
    encryptedBundle,
    sha256: encryptedSha256,
    sizeBytes: encryptedBundle.length,
    highContextWarning: estimatedContextTokens > HIGH_CONTEXT_TOKEN_WARNING,
    meta: {
      engine,
      repo_fingerprint: repoInfo.repoFingerprint,
      source_branch: repoInfo.branch,
      title: bundleObject.title,
      turn_count: turnCount,
      estimated_context_tokens: estimatedContextTokens,
      fork_mode: forkMode,
      has_dirty_patch: Boolean(dirtyPatch),
      attachments_mode: bundleObject.attachments_mode,
      redacted_secret_count: totalRedacted,
      redacted_categories: Array.from(redactedCategories),
      sender_device_id: senderDeviceId || '',
      sender_key_id: senderKeyId || '',
      bundle_signature: signature,
      bundle_nonce: b64urlEncode(bundleNonce),
      wrapped_keys: wrappedKeys,
    },
  };
}

/**
 * Decrypt, verify, rewrite paths & UUIDs, and materialize a Team Session Fork
 * into the recipient's local Claude Code or Codex session store (plus optional Git Worktree).
 */
export function importSessionFork({
  encryptedBundle,
  meta,
  localUserId,
  localDeviceId,
  localKeyId,
  localX25519PrivateKey,
  senderSignPublicKey,
  targetWorkspaceDir,
  applyDirtyPatchInWorktree = false,
  claudeProjectsRoot = path.join(os.homedir(), '.claude', 'projects'),
  codexSessionsRoot = path.join(os.homedir(), '.codex', 'sessions'),
  attachmentsBaseDir = path.join(os.homedir(), '.originrouter', 'fork-attachments'),
}) {
  const actualSha256 = crypto.createHash('sha256').update(encryptedBundle).digest('hex');
  if (!senderSignPublicKey || !meta.bundle_signature) {
    const err = new Error('Fork bundle Ed25519 signature and sender public key are required.');
    err.code = 'fork_signature_required';
    throw err;
  }
  const ok = crypto.verify(
    null,
    Buffer.concat([FORK_BUNDLE_SIGN_DOMAIN, Buffer.from(actualSha256, 'utf8')]),
    ed25519PublicKeyFromRaw(senderSignPublicKey),
    b64urlDecode(meta.bundle_signature)
  );
  if (!ok) {
    const err = new Error('Fork bundle Ed25519 signature verification failed.');
    err.code = 'fork_signature_invalid';
    throw err;
  }

  const wrapped = (meta.wrapped_keys || []).find(
    (entry) =>
      Number(entry.user_id) === Number(localUserId) &&
      String(entry.device_id) === String(localDeviceId) &&
      (!localKeyId || String(entry.key_id) === String(localKeyId))
  );
  if (!wrapped) {
    const err = new Error('No wrapped key entry matches this device.');
    err.code = 'fork_device_key_not_wrapped';
    throw err;
  }

  const cek = unwrapCekForDevice(wrapped, localX25519PrivateKey);
  const nonce = b64urlDecode(meta.bundle_nonce);
  const ciphertext = encryptedBundle.subarray(0, encryptedBundle.length - 16);
  const tag = encryptedBundle.subarray(encryptedBundle.length - 16);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', cek, nonce, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  const gzipped = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const bundleObject = JSON.parse(zlib.gunzipSync(gzipped).toString('utf8'));

  const resolvedTarget = canonicalRealPath(targetWorkspaceDir);
  const targetRepo = computeRepoFingerprint(resolvedTarget);
  const repoMismatch =
    Boolean(bundleObject.repo_fingerprint) &&
    Boolean(targetRepo.repoFingerprint) &&
    bundleObject.repo_fingerprint !== targetRepo.repoFingerprint;

  let effectiveWorkspace = resolvedTarget;
  let worktreePath = null;
  if (applyDirtyPatchInWorktree && bundleObject.dirty_patch) {
    const wtDir = path.join(
      os.tmpdir(),
      `or-fork-wt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    );
    execFileSync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
      cwd: resolvedTarget,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    try {
      execFileSync('git', ['apply', '--whitespace=nowarn', '-'], {
        cwd: wtDir,
        input: bundleObject.dirty_patch,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 10000,
      });
    } catch (applyErr) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
          cwd: resolvedTarget,
          stdio: 'ignore',
          timeout: 5000,
        });
      } catch {
        // best-effort cleanup
      }
      throw applyErr;
    }
    effectiveWorkspace = canonicalRealPath(wtDir);
    worktreePath = effectiveWorkspace;
  }

  const newSessionId = crypto.randomUUID();
  const forkAttachDir = path.join(attachmentsBaseDir, newSessionId);
  if (Array.isArray(bundleObject.attachments) && bundleObject.attachments.length > 0) {
    fs.mkdirSync(forkAttachDir, { recursive: true });
    for (const att of bundleObject.attachments) {
      const safeName = path.basename(String(att.id || att.filename || 'attachment.bin'));
      if (!safeName || safeName === '.' || safeName === '..') continue;
      fs.writeFileSync(path.join(forkAttachDir, safeName), Buffer.from(att.dataBase64, 'base64'));
    }
  }

  const uuidMap = new Map();
  const mapUuid = (oldId) => {
    if (!oldId) return oldId;
    if (!uuidMap.has(oldId)) uuidMap.set(oldId, crypto.randomUUID());
    return uuidMap.get(oldId);
  };

  const outLines = [];
  for (const rawLine of String(bundleObject.jsonl || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parsedRec = JSON.parse(rawLine);
    const rec = deepTransformStrings(parsedRec, (s) =>
      materializePortablePaths(s, effectiveWorkspace).replace(/\$FORK_ATTACHMENTS/g, forkAttachDir)
    );

    if (bundleObject.engine === 'claude') {
      if ('sessionId' in rec) rec.sessionId = newSessionId;
      if ('cwd' in rec) rec.cwd = effectiveWorkspace;
      if ('uuid' in rec) rec.uuid = mapUuid(rec.uuid);
      if ('parentUuid' in rec && rec.parentUuid) rec.parentUuid = mapUuid(rec.parentUuid);
    } else if (bundleObject.engine === 'codex') {
      if (rec.type === 'session_meta' && rec.payload) {
        rec.payload.id = newSessionId;
        rec.payload.cwd = effectiveWorkspace;
      }
    }
    outLines.push(JSON.stringify(rec));
  }

  let outputFilePath = '';
  if (bundleObject.engine === 'claude') {
    const projectDir = path.join(claudeProjectsRoot, encodeClaudeProjectDirName(effectiveWorkspace));
    fs.mkdirSync(projectDir, { recursive: true });
    outputFilePath = path.join(projectDir, `${newSessionId}.jsonl`);
  } else {
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const dir = path.join(codexSessionsRoot, yyyy, mm, dd);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    outputFilePath = path.join(dir, `rollout-${stamp}-${newSessionId}.jsonl`);
  }

  fs.writeFileSync(outputFilePath, outLines.join('\n') + '\n', 'utf8');

  return {
    engine: bundleObject.engine,
    sessionId: newSessionId,
    sessionFilePath: outputFilePath,
    workspaceDir: effectiveWorkspace,
    worktreePath,
    repoMismatch,
    importedRecordCount: outLines.length,
    importedAttachmentCount: (bundleObject.attachments || []).length,
  };
}
