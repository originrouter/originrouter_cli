import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { computeRepoFingerprint } from './repoFingerprint.js';

const DEFAULT_PRESENCE_TTL_MS = 5 * 60 * 1000;

function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function resolveCanonicalTargetPath(absPath) {
  if (fs.existsSync(absPath)) return fs.realpathSync(absPath);
  const parts = [];
  let curr = absPath;
  while (curr && !fs.existsSync(curr)) {
    parts.unshift(path.basename(curr));
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  const base = curr && fs.existsSync(curr) ? fs.realpathSync(curr) : curr;
  return path.join(base, ...parts);
}

/**
 * Scan uncommitted dirty paths via `git status --porcelain=v1` (~35ms).
 * Returns ONLY relative paths + branch + repo_fingerprint — zero file content.
 */
export function scanDirtyPaths(workspaceDir) {
  const repoInfo = computeRepoFingerprint(workspaceDir);
  if (!repoInfo.repoFingerprint) {
    return {
      repoFingerprint: '',
      branch: repoInfo.branch,
      dirtyRelPaths: [],
      repoRoot: repoInfo.repoRoot,
    };
  }
  let stdout = '';
  try {
    stdout = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], {
      cwd: repoInfo.repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
  } catch {
    stdout = '';
  }

  const paths = new Set();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let rel = rawLine.slice(3).trim();
    // Handle rename lines `old -> new`
    if (rel.includes(' -> ')) {
      rel = rel.split(' -> ').pop().trim();
    }
    if (rel.startsWith('"') && rel.endsWith('"')) {
      rel = rel.slice(1, -1);
    }
    const normalized = normalizeRelPath(rel);
    if (normalized) paths.add(normalized);
  }

  return {
    repoFingerprint: repoInfo.repoFingerprint,
    branch: repoInfo.branch,
    dirtyRelPaths: Array.from(paths).sort(),
    repoRoot: repoInfo.repoRoot,
  };
}

/**
 * Live Uncommitted Repo Radar coordinator.
 * Supports stealth mode, 3 enforcement levels (`off` | `warn` | `block`),
 * 5-minute peer presence decay, and 3-engine write collision interception.
 */
export class RepoRadarCoordinator {
  constructor({
    localUserId = 0,
    localDeviceId = '',
    mode = 'warn',
    stealth = false,
    presenceTtlMs = DEFAULT_PRESENCE_TTL_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.localUserId = Number(localUserId);
    this.localDeviceId = String(localDeviceId || '');
    this.mode = mode; // 'off' | 'warn' | 'block'
    this.stealth = Boolean(stealth);
    this.presenceTtlMs = presenceTtlMs;
    this._now = nowFn;
    // repoFingerprint -> Map(`${userId}:${deviceId}`, presenceEntry)
    this._peersByRepo = new Map();
  }

  setMode(mode) {
    if (!['off', 'warn', 'block'].includes(mode)) {
      throw new Error(`Invalid radar mode: ${mode}`);
    }
    this.mode = mode;
  }

  setStealth(stealth) {
    this.stealth = Boolean(stealth);
  }

  buildOutboundPresence(workspaceDir, { intentTitle = '' } = {}) {
    if (this.stealth) return null;
    const scan = scanDirtyPaths(workspaceDir);
    if (!scan.repoFingerprint) return null;
    return {
      type: 'team.radar.update',
      repo_fingerprint: scan.repoFingerprint,
      branch: scan.branch,
      dirty_rel_paths: scan.dirtyRelPaths,
      intent_title: String(intentTitle || '').slice(0, 120),
      updated_at: this._now(),
    };
  }

  ingestPeerPresence({
    userId,
    displayName = '',
    deviceId,
    repoFingerprint,
    branch = '',
    dirtyRelPaths = [],
    intentTitle = '',
    updatedAt = null,
  }) {
    if (!repoFingerprint) return;
    if (Number(userId) === this.localUserId && String(deviceId) === this.localDeviceId) {
      return;
    }
    let repoMap = this._peersByRepo.get(repoFingerprint);
    if (!repoMap) {
      repoMap = new Map();
      this._peersByRepo.set(repoFingerprint, repoMap);
    }
    const key = `${userId}:${deviceId}`;
    const paths = new Set((dirtyRelPaths || []).map(normalizeRelPath).filter(Boolean));
    if (paths.size === 0) {
      repoMap.delete(key);
      return;
    }
    repoMap.set(key, {
      userId: Number(userId),
      displayName: displayName || `Teammate #${userId}`,
      deviceId: String(deviceId),
      repoFingerprint,
      branch: String(branch || ''),
      dirtyRelPaths: paths,
      intentTitle: String(intentTitle || ''),
      updatedAt: updatedAt ?? this._now(),
    });
  }

  pruneExpired() {
    const cutoff = this._now() - this.presenceTtlMs;
    for (const [repoFp, repoMap] of this._peersByRepo.entries()) {
      for (const [peerKey, entry] of repoMap.entries()) {
        if (entry.updatedAt < cutoff) {
          repoMap.delete(peerKey);
        }
      }
      if (repoMap.size === 0) {
        this._peersByRepo.delete(repoFp);
      }
    }
  }

  listActivePeers(repoFingerprint) {
    this.pruneExpired();
    const repoMap = this._peersByRepo.get(repoFingerprint);
    if (!repoMap) return [];
    return Array.from(repoMap.values()).map((entry) => ({
      ...entry,
      dirtyRelPaths: Array.from(entry.dirtyRelPaths),
    }));
  }

  /**
   * Evaluate whether writing to `targetPath` collides with any teammate's
   * live uncommitted edits. Used by Claude `PreToolUse`, Codex `fileChange` &
   * `Bash`, and `agy` `PreToolUse`.
   */
  async evaluateWriteCollision({
    workspaceDir,
    targetPath,
    interactivePromptFn = null,
  }) {
    if (this.mode === 'off') {
      return { decision: 'allow', collisions: [] };
    }
    this.pruneExpired();
    const repoInfo = computeRepoFingerprint(workspaceDir);
    if (!repoInfo.repoFingerprint) {
      return { decision: 'allow', collisions: [] };
    }

    const repoRoot = fs.existsSync(repoInfo.repoRoot)
      ? fs.realpathSync(repoInfo.repoRoot)
      : path.resolve(repoInfo.repoRoot);
    const absTarget = path.isAbsolute(targetPath)
      ? targetPath
      : path.resolve(repoRoot, targetPath);
    const canonicalTarget = resolveCanonicalTargetPath(absTarget);
    const rel = normalizeRelPath(path.relative(repoRoot, canonicalTarget));
    if (!rel || rel.startsWith('..')) {
      return { decision: 'allow', collisions: [] };
    }

    const repoMap = this._peersByRepo.get(repoInfo.repoFingerprint);
    if (!repoMap) {
      return { decision: 'allow', collisions: [] };
    }

    const collisions = [];
    for (const peer of repoMap.values()) {
      if (peer.dirtyRelPaths.has(rel)) {
        collisions.push({
          userId: peer.userId,
          displayName: peer.displayName,
          deviceId: peer.deviceId,
          branch: peer.branch,
          intentTitle: peer.intentTitle,
          relPath: rel,
        });
      }
    }

    if (collisions.length === 0) {
      return { decision: 'allow', collisions: [] };
    }

    const first = collisions[0];
    const reason =
      `Repo Radar collision on ${rel}: ${first.displayName} has uncommitted changes` +
      (first.branch ? ` on branch "${first.branch}"` : '') +
      (first.intentTitle ? ` (${first.intentTitle})` : '') +
      '.';

    if (this.mode === 'warn') {
      return { decision: 'allow', warning: reason, collisions };
    }

    // `block` mode: allow interactive approval callback (e.g. holdable timeout channel)
    if (typeof interactivePromptFn === 'function') {
      const userChoice = await interactivePromptFn({ relPath: rel, reason, collisions });
      if (userChoice === 'allow_once') {
        return { decision: 'allow', warning: reason, collisions, overriddenByUser: true };
      }
    }

    return {
      decision: 'deny',
      reason,
      collisions,
    };
  }
}
