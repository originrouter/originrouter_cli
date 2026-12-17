import { join } from "node:path";
import { makeJsonMcpAdapter } from "./nativeConfig.js";

export const claudeAdapter = makeJsonMcpAdapter("claude", (scope, { home, workspace }) =>
  scope === "project" ? workspace && join(workspace, ".mcp.json") : join(home, ".claude.json"));

export function claudeHookLocations({ home, workspace }, claudeHome) {
  return [
    { file: join(claudeHome(home), "settings.json"), harness: "claude", scope: "user" },
    ...(workspace ? [{ file: join(workspace, ".claude", "settings.json"), harness: "claude", scope: "project" }] : []),
  ];
}
