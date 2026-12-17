import { join } from "node:path";
import { readNativeJson, writeNativeFile } from "./nativeConfig.js";

export class DisabledExtensionStore {
  constructor(stateDir) {
    this.path = join(stateDir, "disabled-extensions.json");
  }

  get(domain) {
    const { json } = readNativeJson(this.path);
    return Array.isArray(json[domain]) ? json[domain] : [];
  }

  update(domain, key, entry) {
    const { raw, json } = readNativeJson(this.path);
    const current = Array.isArray(json[domain]) ? json[domain] : [];
    const next = current.filter((row) => row.key !== key);
    if (entry) next.push({ ...entry, key });
    if (next.length === current.length && !entry) return;
    writeNativeFile(this.path, raw, JSON.stringify({ ...json, [domain]: next }, null, 2) + "\n");
  }
}
