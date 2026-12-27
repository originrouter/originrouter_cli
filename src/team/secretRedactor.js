import fs from 'node:fs';
import path from 'node:path';

const BUILTIN_SECRET_PATTERNS = [
  { name: 'anthropic_key', regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'openai_key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'aliyun_access_key', regex: /\bLTAI[0-9A-Za-z]{12,24}\b/g },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: 'slack_token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'stripe_key', regex: /\b(?:rk|sk|pk)_live_[0-9A-Za-z]{16,}\b/g },
  {
    name: 'db_dsn',
    regex: /\b(?:mysql|postgres|postgresql|redis|rediss|mongodb\+srv|mongodb):\/\/[^/\s:@]+:[^/\s@]+@[^\s"'`]+/gi,
  },
  {
    name: 'pem_private_key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    name: 'bearer_token',
    regex: /(\bAuthorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    preserveGroup1: true,
  },
  {
    name: 'env_secret_assignment',
    regex: /(\b(?:MYSQL_PWD|REDIS_URL|DATABASE_URL|API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\s*=\s*["']?)([^\s"'`]{8,})/gi,
    preserveGroup1: true,
  },
];

const ENV_FILENAMES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.staging',
];

const NON_SECRET_PLACEHOLDERS = new Set([
  'localhost',
  '127.0.0.1',
  'development',
  'production',
  'staging',
  'true',
  'false',
  'changeme',
  'your-api-key',
  'placeholder',
]);

/**
 * Read secret values from workspace `.env*` files so literal secrets present in
 * session transcripts are scrubbed even if they don't match a known prefix.
 */
export function loadWorkspaceEnvSecrets(workspaceDir) {
  const secrets = new Set();
  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return [];
  }
  for (const filename of ENV_FILENAMES) {
    const filePath = path.join(workspaceDir, filename);
    if (!fs.existsSync(filePath)) continue;
    let content = '';
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val.length < 8) continue;
      if (NON_SECRET_PLACEHOLDERS.has(val.toLowerCase())) continue;
      // Only ingest likely sensitive env keys or high-entropy values
      if (
        /(KEY|SECRET|TOKEN|PASS|PWD|CRED|AUTH|DSN|URI|URL|CERT|SIGN)/i.test(key) ||
        val.length >= 20
      ) {
        secrets.add(val);
      }
    }
  }
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * Redact secrets from an arbitrary string using built-in regexes + extra `.env` literals.
 */
export function redactSecretsInText(input, extraSecrets = []) {
  let text = String(input ?? '');
  let redactedCount = 0;
  const categories = new Set();

  for (const literal of extraSecrets) {
    if (!literal || literal.length < 8) continue;
    if (text.includes(literal)) {
      const parts = text.split(literal);
      redactedCount += parts.length - 1;
      text = parts.join('[REDACTED:ENV_SECRET]');
      categories.add('workspace_env');
    }
  }

  for (const rule of BUILTIN_SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.preserveGroup1) {
      text = text.replace(rule.regex, (_match, prefix) => {
        redactedCount += 1;
        categories.add(rule.name);
        return `${prefix}[REDACTED:${rule.name.toUpperCase()}]`;
      });
    } else {
      text = text.replace(rule.regex, () => {
        redactedCount += 1;
        categories.add(rule.name);
        return `[REDACTED:${rule.name.toUpperCase()}]`;
      });
    }
  }

  return {
    text,
    redactedCount,
    categories: Array.from(categories),
  };
}
