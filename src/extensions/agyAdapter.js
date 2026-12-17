import { join } from "node:path";
import { makeJsonMcpAdapter } from "./nativeConfig.js";

export const agyAdapter = makeJsonMcpAdapter("agy", (scope, { home }) =>
  scope === "user" ? join(home, ".gemini", "config", "mcp_config.json") : null);

export function agyHookLocations({ home, workspace }) {
  return [
    { file: join(home, ".gemini", "config", "hooks.json"), harness: "agy", scope: "user" },
    ...(workspace ? [{ file: join(workspace, ".agents", "hooks.json"), harness: "agy", scope: "project" }] : []),
  ];
}
