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
  const match = /^\s*(\[\[.*\]\]|\[.*\])\s*(?:#.*)?$/.exec(line.trimEnd());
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

function spans(original, name) {
  const matches = [];
  let block = null;
  let offset = 0;
  let quote = null;
  for (const line of original.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const header = quote == null ? tableHeader(line) : null;
    if (header) {
      if (block) matches.push({ ...block, end: offset });
      block = header[0] === "mcp_servers" && header[1] === name ? { start: offset, header } : null;
    }
    for (let index = 0; index < line.length; index++) {
      if (quote) {
        if (quote.startsWith('"') && line[index] === "\\") { index++; continue; }
        if (line.startsWith(quote, index)) {
          index += quote.length - 1;
          quote = null;
        }
      } else {
        if (line[index] === "#") break;
        if (line[index] === '"' || line[index] === "'") {
          quote = line[index].repeat(line.startsWith(line[index].repeat(3), index) ? 3 : 1);
          index += quote.length - 1;
        }
      }
    }
    offset += line.length;
  }
  if (block) matches.push({ ...block, end: offset });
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
  if (config && previous.mcp_servers?.[name] &&
      JSON.stringify({ ...previous.mcp_servers[name], enabled: config.enabled }) === JSON.stringify(config)) {
    const { start, end } = blocks.find(({ header }) => header.length === 2);
    const table = original.slice(start, end);
    const enabled = /^([ \t]*enabled[ \t]*=[ \t]*)(?:true|false)([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
    const value = String(config.enabled);
    const modified = enabled.test(table) ? table.replace(enabled, (_, prefix, suffix) => prefix + value + suffix)
      : table.replace(/(\r?\n|$)/, (ending) => `${ending || newline}enabled = ${value}${newline}`);
    const output = original.slice(0, start) + modified + original.slice(end);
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
    const intactLines = (original.slice(block.start, block.end).match(/[^\n]*\n|[^\n]+$/g) || [])
      .flatMap((line) => {
        if (/^[ \t]*(?:#|\r?$)/.test(line.trimEnd())) return [line];
        const comment = /(?:^|[ \t])(#[^\r\n]*)/.exec(line);
        return comment ? [comment[1] + newline] : [];
      });
    output += original.slice(offset, block.start) + insertion + intactLines.join("");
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
