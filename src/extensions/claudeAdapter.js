import { join } from "node:path";
import { makeJsonMcpAdapter } from "./nativeConfig.js";

export const claudeAdapter = makeJsonMcpAdapter("claude", (scope, { home, workspace }) =>
  scope === "project" ? workspace && join(workspace, ".mcp.json") : join(home, ".claude.json"));
