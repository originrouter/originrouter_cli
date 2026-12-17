import { join } from "node:path";
import { makeJsonMcpAdapter } from "./nativeConfig.js";

export const agyAdapter = makeJsonMcpAdapter("agy", (scope, { home }) =>
  scope === "user" ? join(home, ".gemini", "config", "mcp_config.json") : null);
