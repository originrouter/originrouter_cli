import { execFileSync } from 'node:child_process';

function normalizePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Compile a lightweight POSIX glob (`**`, `*`, `?`) into a RegExp.
 */
export function globToRegExp(globPattern) {
  const norm = normalizePath(globPattern);
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

export function pathMatchesGlob(relPath, globPattern) {
  const cleanPath = normalizePath(relPath);
  const cleanGlob = normalizePath(globPattern);
  if (!cleanPath || !cleanGlob) return false;
  return globToRegExp(cleanGlob).test(cleanPath);
}

/**
 * Select Top-K scoped team project memories matching the active files.
 * Strictly ignores `group_stale` and `group_deleted` items and reports
 * exact token savings compared to injecting the full corpus.
 */
export function selectScopedMemories({
  memories = [],
  activeRelPaths = [],
  topK = 5,
  includeRepoWideFallback = true,
}) {
  const cleanActive = (activeRelPaths || []).map(normalizePath).filter(Boolean);
  const activePool = memories.filter((m) => m && m.status === 'group_active');
  const totalCorpusChars = activePool.reduce((acc, m) => acc + String(m.content || '').length, 0);

  const scored = [];
  for (const mem of activePool) {
    const globs = Array.isArray(mem.path_globs)
      ? mem.path_globs
      : Array.isArray(mem.pathGlobs)
        ? mem.pathGlobs
        : [];
    let matchScore = 0;
    const matchedGlobs = [];

    if (globs.length === 0) {
      if (includeRepoWideFallback) {
        matchScore = 10;
      }
    } else {
      for (const glob of globs) {
        if (cleanActive.some((p) => pathMatchesGlob(p, glob))) {
          const specificity = glob.includes('**') ? 40 : glob.includes('*') ? 60 : 100;
          if (specificity > matchScore) matchScore = specificity;
          matchedGlobs.push(glob);
        }
      }
    }

    if (matchScore > 0) {
      const hits = Number(mem.hit_count ?? mem.hitCount ?? 0);
      scored.push({
        memory: mem,
        score: matchScore + Math.min(20, hits),
        matchedGlobs,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const selected = scored.slice(0, Math.max(1, topK));
  const injectedChars = selected.reduce(
    (acc, entry) => acc + String(entry.memory.content || '').length,
    0
  );
  const totalTokens = Math.ceil(totalCorpusChars / 4);
  const injectedTokens = Math.ceil(injectedChars / 4);
  const savedTokens = Math.max(0, totalTokens - injectedTokens);
  const savedPercent =
    totalTokens > 0 ? Math.round((savedTokens / totalTokens) * 1000) / 10 : 0;

  return {
    selected: selected.map((s) => ({
      ...s.memory,
      matchedGlobs: s.matchedGlobs,
    })),
    totalActiveCount: activePool.length,
    injectedCount: selected.length,
    totalTokens,
    injectedTokens,
    savedTokens,
    savedPercent,
  };
}

const GIT_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

/**
 * Check whether any active scoped memories have become stale because commits
 * since `verified_commit` modified files matching their `path_globs`.
 */
export function detectStaleMemories(workspaceDir, memories = []) {
  const staleIds = [];
  const changedByCommit = new Map();
  for (const mem of memories) {
    if (!mem || mem.status !== 'group_active') continue;
    const commit = String(mem.verified_commit ?? mem.verifiedCommit ?? '').trim();
    const globs = Array.isArray(mem.path_globs)
      ? mem.path_globs
      : Array.isArray(mem.pathGlobs)
        ? mem.pathGlobs
        : [];
    if (!GIT_SHA_RE.test(commit) || globs.length === 0) continue;

    let changedFiles = changedByCommit.get(commit);
    if (changedFiles === undefined) {
      try {
        const diffOut = execFileSync('git', ['diff', '--name-only', `${commit}..HEAD`, '--'], {
          cwd: workspaceDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
        });
        changedFiles = diffOut.split(/\r?\n/).map(normalizePath).filter(Boolean);
      } catch {
        changedFiles = null;
      }
      changedByCommit.set(commit, changedFiles);
    }
    if (!changedFiles) continue;
    if (changedFiles.some((file) => globs.some((g) => pathMatchesGlob(file, g)))) {
      staleIds.push(mem.id);
    }
  }
  return staleIds;
}

/**
 * Format selected scoped memories for injection into Claude Code
 * (`--append-system-prompt`), Codex (`-c developer_instructions`), or `agy`.
 */
export function formatProjectBrainInjection(selectionResult) {
  const items = selectionResult?.selected || [];
  if (items.length === 0) return '';
  const lines = [
    '<team_project_brain>',
    'Relevant team conventions matched to your current working paths:',
  ];
  for (const item of items) {
    const scopeTag =
      Array.isArray(item.matchedGlobs) && item.matchedGlobs.length > 0
        ? `[${item.matchedGlobs.join(', ')}] `
        : '[repo] ';
    lines.push(`- ${scopeTag}${String(item.content || '').trim()}`);
  }
  lines.push('</team_project_brain>');
  return lines.join('\n');
}
