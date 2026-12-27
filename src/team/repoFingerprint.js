import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Normalize a Git remote URL into a canonical host/path string without
 * credentials, protocol differences, casing differences, or `.git` suffix.
 */
export function normalizeGitRemoteUrl(rawUrl) {
  let value = String(rawUrl || '').trim();
  if (!value) return '';

  // Strip ssh SCP-like syntax: git@github.com:org/repo.git -> github.com/org/repo
  const scpMatch = value.match(/^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(.+)$/);
  if (scpMatch && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = `${scpMatch[1]}/${scpMatch[2]}`;
  } else {
    // Strip protocol and any embedded username:password@
    value = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    value = value.replace(/^[^@/]+@/, '');
  }

  value = value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
  value = value.replace(/\.git$/i, '');
  return value.toLowerCase();
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Compute a privacy-preserving repo fingerprint (`repo_<24hex>`).
 * Never uploads raw remote URLs, tokens, or source code.
 */
export function computeRepoFingerprint(cwd) {
  const resolved = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const topLevel = runGit(resolved, ['rev-parse', '--show-toplevel']);
  const gitDir = topLevel || resolved;
  const branch = runGit(gitDir, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'main';
  const headSha = runGit(gitDir, ['rev-parse', 'HEAD']) || '';

  const remoteUrl = runGit(gitDir, ['config', '--get', 'remote.origin.url']);
  const normalizedRemote = normalizeGitRemoteUrl(remoteUrl);
  let basis = '';
  let source = 'none';

  if (normalizedRemote) {
    basis = `remote:${normalizedRemote}`;
    source = 'remote_origin';
  } else {
    const rootCommits = runGit(gitDir, ['rev-list', '--max-parents=0', 'HEAD']);
    const firstRoot = rootCommits.split(/\r?\n/).filter(Boolean)[0] || '';
    if (firstRoot) {
      basis = `root:${firstRoot.toLowerCase()}`;
      source = 'root_commit';
    }
  }

  if (!basis) {
    return {
      repoFingerprint: '',
      source: 'not_git_repo',
      displayName: path.basename(resolved),
      branch,
      headSha,
      repoRoot: gitDir,
    };
  }

  const hash = crypto
    .createHash('sha256')
    .update(`originrouter/repo-fp/v1\n${basis}`)
    .digest('hex')
    .slice(0, 24);

  return {
    repoFingerprint: `repo_${hash}`,
    source,
    displayName: path.basename(gitDir),
    branch,
    headSha,
    repoRoot: gitDir,
  };
}
