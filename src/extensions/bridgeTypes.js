export const extensionBridgeTypes = [
  "skills.install", "skills.target", "skills.delete", "rules.get", "rules.set", "rules.link",
  "inventory", "mcp.upsert", "mcp.target", "mcp.delete", "mcp.test", "result",
].map((action) => `local_control.extensions.${action}`);
