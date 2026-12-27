import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecretsInText } from './secretRedactor.js';

const DEFAULT_SIDECAR_PATH = path.join(os.homedir(), '.originrouter', 'shared-kit-state.json');
const SAFE_SKILL_SLUG = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const SAFE_RULE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/;
const ALLOWED_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'Notification', 'Stop']);

function assertSafeTargetWithin(workspaceDir, targetPath) {
  const realRoot = fs.realpathSync(workspaceDir);
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    const err = new Error(`Refusing to write through symlink: ${targetPath}`);
    err.code = 'shared_kit_symlink_forbidden';
    throw err;
  }
  const parent = path.dirname(targetPath);
  if (fs.existsSync(parent)) {
    const realParent = fs.realpathSync(parent);
    const rel = path.relative(realRoot, realParent);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      const err = new Error(`Target path escapes workspace: ${targetPath}`);
      err.code = 'shared_kit_path_escape';
      throw err;
    }
  }
}

/**
 * Prepare a local Skill, MCP server, Rule, or Hook for team sharing.
 * Strictly strips all MCP `env` secret values into `envSchema` placeholders
 * and rejects any leaked secrets in args/command/content.
 */
export function prepareSharedKitExport({
  kind,
  name,
  description = '',
  repoFingerprint = '',
  sourceConfig = {},
}) {
  if (!['skill', 'mcp_template', 'rule', 'hook'].includes(kind)) {
    const err = new Error(`Unsupported Shared Kit kind: ${kind}`);
    err.code = 'invalid_shared_kit_kind';
    throw err;
  }

  let payload = {};
  if (kind === 'mcp_template') {
    const envSchema = [];
    if (sourceConfig.env && typeof sourceConfig.env === 'object') {
      for (const envKey of Object.keys(sourceConfig.env)) {
        envSchema.push({
          key: envKey,
          required: true,
          description: `Local secret for ${envKey} (fill on your device)`,
        });
      }
    }
    if (Array.isArray(sourceConfig.envSchema)) {
      for (const item of sourceConfig.envSchema) {
        if (item?.key && !envSchema.some((e) => e.key === item.key)) {
          envSchema.push({
            key: String(item.key),
            required: item.required !== false,
            description: String(item.description || ''),
          });
        }
      }
    }
    payload = {
      command: String(sourceConfig.command || ''),
      args: Array.isArray(sourceConfig.args) ? sourceConfig.args.map(String) : [],
      transport: String(sourceConfig.transport || 'stdio'),
      envSchema,
    };
    if (sourceConfig.url) {
      payload.url = String(sourceConfig.url);
    }
  } else if (kind === 'skill') {
    payload = {
      slug: String(sourceConfig.slug || name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-')),
      markdown: String(sourceConfig.markdown || ''),
    };
  } else if (kind === 'rule') {
    payload = {
      filename: String(sourceConfig.filename || `${name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-')}.md`),
      markdown: String(sourceConfig.markdown || ''),
      globs: Array.isArray(sourceConfig.globs) ? sourceConfig.globs.map(String) : [],
    };
  } else if (kind === 'hook') {
    payload = {
      event: String(sourceConfig.event || 'PreToolUse'),
      matcher: String(sourceConfig.matcher || ''),
      command: String(sourceConfig.command || ''),
      timeoutMs: Number(sourceConfig.timeoutMs || 5000),
    };
  }

  // Mandatory zero-secret check before export
  const scan = redactSecretsInText(JSON.stringify(payload));
  if (scan.redactedCount > 0) {
    const err = new Error(
      `Refusing to export Shared Kit item "${name}": detected ${scan.redactedCount} secret(s) (${scan.categories.join(', ')}).`
    );
    err.code = 'shared_kit_secret_detected';
    throw err;
  }

  return {
    kind,
    name: String(name).trim(),
    description: String(description).trim(),
    repo_fingerprint: String(repoFingerprint || ''),
    requires_review: kind === 'hook',
    payload,
  };
}

/**
 * Sidecar metadata store (`~/.originrouter/shared-kit-state.json`).
 * Stores `_source` provenance and local per-item disable state WITHOUT
 * polluting native `.mcp.json` or `config.toml` schemas.
 */
export class SharedKitSidecarStore {
  constructor(filePath = DEFAULT_SIDECAR_PATH) {
    this.filePath = filePath;
  }

  read() {
    if (!fs.existsSync(this.filePath)) {
      return { version: 1, items: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return { version: 1, items: parsed?.items && typeof parsed.items === 'object' ? parsed.items : {} };
    } catch {
      return { version: 1, items: {} };
    }
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }

  recordInstall({ itemId, groupId, kind, name, version, installedPath }) {
    const state = this.read();
    state.items[itemId] = {
      groupId: Number(groupId),
      kind,
      name,
      version: Number(version || 1),
      installedPath,
      disabledLocally: Boolean(state.items[itemId]?.disabledLocally),
      installedAt: Date.now(),
    };
    this.write(state);
    return state.items[itemId];
  }

  setLocalDisabled(itemId, disabled) {
    const state = this.read();
    if (!state.items[itemId]) return null;
    state.items[itemId].disabledLocally = Boolean(disabled);
    this.write(state);
    return state.items[itemId];
  }
}

/**
 * Install a Shared Kit item cleanly into a workspace without polluting native configs.
 */
export function installSharedKitItem({
  groupId,
  item,
  workspaceDir,
  localEnvValues = {},
  explicitHookApproved = false,
  sidecarStore = new SharedKitSidecarStore(),
}) {
  if (!item || !item.kind) {
    const err = new Error('Invalid Shared Kit item.');
    err.code = 'invalid_shared_kit_item';
    throw err;
  }

  if (item.kind === 'hook' && !explicitHookApproved) {
    const err = new Error(
      `Hook "${item.name}" executes local shell commands and requires explicit plaintext review approval.`
    );
    err.code = 'hook_explicit_review_required';
    throw err;
  }

  let installedPath = '';
  const payload = item.payload || {};

  if (item.kind === 'mcp_template') {
    const schema = Array.isArray(payload.envSchema) ? payload.envSchema : [];
    const envObj = {};
    const missing = [];
    for (const entry of schema) {
      const k = String(entry.key || '').trim();
      if (!k) continue;
      const val = localEnvValues[k];
      if (entry.required !== false && (!val || !String(val).trim())) {
        missing.push(k);
      } else if (val !== undefined && String(val).trim()) {
        envObj[k] = String(val);
      }
    }
    if (missing.length > 0) {
      const err = new Error(`Missing required local MCP env secrets: ${missing.join(', ')}`);
      err.code = 'missing_mcp_env_secrets';
      err.missingKeys = missing;
      throw err;
    }

    const mcpPath = path.join(workspaceDir, '.mcp.json');
    assertSafeTargetWithin(workspaceDir, mcpPath);
    let existing = { mcpServers: {} };
    if (fs.existsSync(mcpPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
        if (!existing.mcpServers || typeof existing.mcpServers !== 'object') {
          existing.mcpServers = {};
        }
      } catch {
        existing = { mcpServers: {} };
      }
    }
    // Strictly clean native `.mcp.json` schema — NO `_source` or unknown keys!
    const serverEntry = {
      command: String(payload.command || ''),
      args: Array.isArray(payload.args) ? payload.args.map(String) : [],
    };
    if (Object.keys(envObj).length > 0) {
      serverEntry.env = envObj;
    }
    existing.mcpServers[item.name] = serverEntry;
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
    fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
    installedPath = mcpPath;
  } else if (item.kind === 'skill') {
    const slug = String(payload.slug || item.name)
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-');
    if (!SAFE_SKILL_SLUG.test(slug)) {
      const err = new Error(`Invalid skill slug: ${slug}`);
      err.code = 'invalid_skill_slug';
      throw err;
    }
    const skillDir = path.join(workspaceDir, '.claude', 'skills', slug);
    fs.mkdirSync(skillDir, { recursive: true });
    installedPath = path.join(skillDir, 'SKILL.md');
    assertSafeTargetWithin(workspaceDir, installedPath);
    fs.writeFileSync(installedPath, String(payload.markdown || ''), 'utf8');
  } else if (item.kind === 'rule') {
    const filename = path.basename(String(payload.filename || `${item.name}.md`));
    if (!SAFE_RULE_FILENAME.test(filename)) {
      const err = new Error(`Invalid rule filename: ${filename}`);
      err.code = 'invalid_rule_filename';
      throw err;
    }
    const rulesDir = path.join(workspaceDir, '.claude', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    installedPath = path.join(rulesDir, filename);
    assertSafeTargetWithin(workspaceDir, installedPath);
    fs.writeFileSync(installedPath, String(payload.markdown || ''), 'utf8');
  } else if (item.kind === 'hook') {
    const evtName = String(payload.event || 'PreToolUse');
    if (!ALLOWED_HOOK_EVENTS.has(evtName)) {
      const err = new Error(`Unsupported hook event: ${evtName}`);
      err.code = 'invalid_hook_event';
      throw err;
    }
    const hooksPath = path.join(workspaceDir, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    assertSafeTargetWithin(workspaceDir, hooksPath);
    let existing = {};
    if (fs.existsSync(hooksPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      } catch {
        existing = {};
      }
    }
    if (!existing.hooks || typeof existing.hooks !== 'object') existing.hooks = {};
    if (!Array.isArray(existing.hooks[evtName])) existing.hooks[evtName] = [];
    const cmd = String(payload.command || '');
    const matcher = String(payload.matcher || '');
    // Deduplicate on re-sync by matcher + command
    const existsAlready = existing.hooks[evtName].some(
      (entry) =>
        entry?.matcher === matcher &&
        Array.isArray(entry?.hooks) &&
        entry.hooks.some((h) => h?.command === cmd)
    );
    if (!existsAlready) {
      existing.hooks[evtName].push({
        matcher,
        hooks: [{ type: 'command', command: cmd }],
      });
    }
    fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
    installedPath = hooksPath;
  }

  const sidecarEntry = sidecarStore.recordInstall({
    itemId: item.id,
    groupId,
    kind: item.kind,
    name: item.name,
    version: item.version,
    installedPath,
  });

  return { installedPath, sidecarEntry };
}

export function estimateKitTokenCost(items = []) {
  let chars = 0;
  for (const item of items) {
    if (item.kind === 'skill' || item.kind === 'rule') {
      chars += String(item.payload?.markdown || '').length;
    } else if (item.kind === 'mcp_template') {
      chars += JSON.stringify(item.payload || {}).length;
    }
  }
  return Math.ceil(chars / 4);
}
