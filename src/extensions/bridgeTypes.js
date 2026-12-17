export const extensionBridgeTypes = [
  "inventory", "mcp.upsert", "mcp.target", "mcp.delete", "mcp.test", "result",
].map((action) => `local_control.extensions.${action}`);
