import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { codexHome, contextError } from "../context/staticScanner.js";
import { checkNativeParent, readNativeFile, writeNativeFile } from "./nativeConfig.js";

function configPath(scope, { home, workspace }) {
  return scope === "project" ? workspace && join(workspace, ".codex", "config.toml") : join(codexHome(home), "config.toml");
}

function list(scope, paths) {
  const path = configPath(scope, paths);
  if (!path) return [];
  checkNativeParent(path, scope === "project" ? paths.workspace : "");
  const document = parse(readNativeFile(path) ?? "");
  return Object.entries(document.mcp_servers || {}).filter(([, config]) => config && typeof config === "object")
    .map(([name, config]) => ({ name, config }));
}

function tableHeader(line) {
  const match = /^\s*(\[\[.*\]\]|\[.*\])\s*$/.exec(line.trimEnd());
  if (!match) return null;
  try {
    let next = parse(match[1]);
    const components = [];
    while (Object.keys(next).length === 1) {
      const key = Object.keys(next)[0];
      components.push(key);
      next = next[key];
      if (Array.isArray(next)) next = next[0];
    }
    return components;
  } catch {
    return null;
  }
}

function* scanTomlLines(document) {
  let quote = null;
  let depth = 0;
  let offset = 0;
  for (const line of document.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const topLevel = quote == null && depth === 0;
    let commentAt = -1;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quote) {
        if (quote[0] === '"' && char === "\\") {
          index++;
        } else if (line.startsWith(quote, index)) {
          index += quote.length - 1;
          // A closing multiline delimiter can have up to two literal quotes.
          if (quote.length === 3) {
            while (line[index + 1] === char) index++;
          }
          quote = null;
        }
      } else if (char === "#") {
        commentAt = index;
        break;
      } else if (char === '"' || char === "'") {
        const triple = char.repeat(3);
        quote = line.startsWith(triple, index) ? triple : char;
        index += quote.length - 1;
      } else if (char === "[" || char === "{") {
        depth++;
      } else if (char === "]" || char === "}") {
        depth--;
      }
    }

    const code = commentAt < 0 ? line : line.slice(0, commentAt);
    const header = topLevel ? tableHeader(code) : null;
    const comment = commentAt < 0 ? null : code.trim() ? line.slice(commentAt) : line;
    yield { line, offset, topLevel, header, comment };
    offset += line.length;
  }
}

function spans(original, name) {
  const matches = [];
  let block = null;
  for (const entry of scanTomlLines(original)) {
    const { line, offset, topLevel, header, comment } = entry;
    if (header) {
      if (block) matches.push({ ...block, end: offset });
      block = header[0] === "mcp_servers" && header[1] === name
        ? { start: offset, header, comments: [], enabled: null }
        : null;
    }
    if (!block) continue;
    if (comment != null || (topLevel && !line.trim())) {
      block.comments.push(comment ?? line);
    }
    if (topLevel && block.header.length === 2 &&
        /^[ \t]*(?:enabled|"enabled"|'enabled')[ \t]*=/.test(line)) {
      block.enabled = entry;
    }
  }
  if (block) matches.push({ ...block, end: original.length });
  return matches;
}

function renderMcp(config, name) {
  return stringify({ mcp_servers: { [name]: config } }, { newlineAfterSection: true });
}

function requiresExactTables(previous, name, blocks) {
  if (previous.mcp_servers?.[name] && !blocks.some(({ header }) => header.length === 2)) {
    throw contextError(409, "codex_mcp_complex_toml");
  }
}

export function patchCodexMcp(original, name, config) {
  const previous = parse(original);
  const blocks = spans(original, name);
  requiresExactTables(previous, name, blocks);
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  if (typeof config?.enabled === "boolean" && previous.mcp_servers?.[name] &&
      JSON.stringify({ ...previous.mcp_servers[name], enabled: config.enabled }) === JSON.stringify(config)) {
    const { start, enabled } = blocks.find(({ header }) => header.length === 2);
    const value = String(config.enabled);
    let output;
    if (enabled) {
      const updated = enabled.line.replace(/^(.*?=[ \t]*)(?:true|false)/, (_match, prefix) => prefix + value);
      output = original.slice(0, enabled.offset) + updated + original.slice(enabled.offset + enabled.line.length);
    } else {
      const headerEnd = original.indexOf("\n", start);
      const offset = headerEnd < 0 ? original.length : headerEnd + 1;
      const gap = headerEnd < 0 ? newline : "";
      output = original.slice(0, offset) + gap + `enabled = ${value}${newline}` + original.slice(offset);
    }
    parse(output);
    return output;
  }
  if (!blocks.length && config == null) return original;
  let insertion = config == null ? "" : renderMcp(config, name).replaceAll("\n", newline);
  if (!blocks.length) {
    const gap = original && !original.endsWith(newline) ? newline : "";
    const output = original + gap + (original ? newline : "") + insertion;
    parse(output);
    return output;
  }
  let offset = 0;
  let output = "";
  for (const block of blocks) {
    const comments = block.comments.map((line) => line.endsWith("\n") ? line : line + newline);
    output += original.slice(offset, block.start) + insertion + comments.join("");
    insertion = "";
    offset = block.end;
  }
  output += original.slice(offset);
  parse(output);
  return output;
}

function write(scope, paths, name, config) {
  const path = configPath(scope, paths);
  if (!path) throw contextError(400, "extension_scope_unsupported");
  checkNativeParent(path, scope === "project" ? paths.workspace : "");
  const original = readNativeFile(path);
  const updated = patchCodexMcp(original ?? "", name, config);
  if (updated !== (original ?? "")) writeNativeFile(path, original, updated);
}

export const codexAdapter = { name: "codex", list, write, configPath };
