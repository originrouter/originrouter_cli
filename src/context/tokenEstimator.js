const sensitiveKey = /key|token|secret|password|auth|cookie|private|database_url/i;
const assignment = /(?<![\w-])((?:"|')?[\w-]*(?:key|token|secret|password|auth|cookie|private|database_url)[\w-]*(?:"|')?\s*(?:=|:)\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;\]}]+)/gi;
const credential = /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const mask = "[redacted]";

export function estimateTokens(value) {
  if (value == null) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let count = 0;
  for (const character of text) count += cjk.test(character) ? 1 / 1.8 : 1 / 4;
  return Math.round(count);
}

export function secretValues(object, output = new Set()) {
  if (output.size >= 256 || !object || typeof object !== "object") return output;
  if (typeof object.name === "string" && sensitiveKey.test(object.name) &&
      typeof object.value === "string" && object.value.length >= 4) output.add(object.value);
  for (const [key, value] of Object.entries(object)) {
    if (output.size >= 256) break;
    if (sensitiveKey.test(key) && typeof value === "string" && value.length >= 4) {
      output.add(value);
      const bare = value.match(/^(?:Basic|Bearer)\s+(\S+)/i)?.[1];
      if (bare?.length >= 4) output.add(bare);
    } else if (value && typeof value === "object") secretValues(value, output);
  }
  return output;
}

export function redactText(value, secrets = secretValues(process.env)) {
  let text = typeof value === "string" ? value : "";
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, mask);
  }
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, mask)
    .replace(/\b(Basic|Bearer)\s+[\w./+=-]+/gi, (_, scheme) => `${scheme} ${mask}`)
    .replace(/\b([a-z][\w+.-]*:\/\/)[^\s/@]+@/gi, `$1${mask}@`)
    .replace(assignment, (_, prefix) => `${prefix}${mask}`)
    .replace(credential, mask);
}

export function redactSecrets(object) {
  const secrets = secretValues(object, secretValues(process.env));
  function visit(value) {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return typeof value === "string" ? redactText(value, secrets) : value;
    return Object.fromEntries(Object.entries(value).map(([key, nested]) =>
      [key, sensitiveKey.test(key) ? mask : visit(nested)]));
  }
  return visit(object);
}
