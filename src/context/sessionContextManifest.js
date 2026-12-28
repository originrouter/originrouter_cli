import { contextError, normalizeRuntime, scanStaticContext } from "./staticScanner.js";
import { getProxySnapshot } from "./proxyPayloadTap.js";
import { redactText } from "./tokenEstimator.js";

const texts = (values, limit = 128) => Array.isArray(values)
  ? values.slice(0, limit).map((value) => redactText(value).slice(0, 191)).filter(Boolean)
  : [];

const statuses = new Map([
  ["connected", "connected"], ["pending", "connecting"], ["connecting", "connecting"],
  ["failed", "failed"], ["needs-auth", "needs_auth"], ["needs_auth", "needs_auth"],
]);

function mergeServers(configured, runtimeServers, wireTools) {
  const servers = new Map(configured.map((server) => [server.name, server]));
  const server = (name) => servers.get(name) || {
    name, provenance: /^(originrouter|originrouter_(?:device|native_device|collab))$/.test(name)
      ? "originrouter" : "runtime",
    status: "configured", transport: null, tools: [], toolCount: 0, estimatedTokens: 0, error: null,
  };
  for (const entry of runtimeServers) {
    const name = redactText(entry?.name).slice(0, 191);
    if (!name) continue;
    const current = server(name);
    const tools = Object.entries(entry.tools || {}).slice(0, 1024).map(([key, tool]) => ({
      name: redactText(tool?.name || key).slice(0, 191),
      description: redactText(tool?.description).slice(0, 400),
    }));
    servers.set(name, { ...current,
      status: statuses.get(entry?.status) || (entry?.authStatus === "notLoggedIn" ? "needs_auth" :
        entry?.tools ? "connected" : current.status),
      tools, toolCount: tools.length, estimatedTokens: Object.values(entry.tools || {}).reduce((sum, tool) => sum + (tool?.estimatedTokens || 0), 0),
      error: entry?.error ? "mcp_unavailable" : null,
    });
  }
  for (const value of wireTools) {
    const match = /^mcp__([^]+?)__(.+)$/.exec(value);
    if (!match) continue;
    const [, name, toolName] = match;
    const current = server(name);
    const tools = current.tools.some((tool) => tool.name === toolName)
      ? current.tools : [...current.tools, { name: toolName, description: "" }];
    servers.set(name, { ...current, tools, toolCount: tools.length });
  }
  return [...servers.values()];
}

export function injectionManifest(session, servers) {
  const deviceServer = servers.find((item) => /^originrouter_(?:native_)?device$/.test(item.name));
  const hasTool = (prefix) => deviceServer?.tools?.some(({ name }) => name.includes(prefix)) === true;
  const hasToolDetails = Boolean(deviceServer?.toolCount);
  const supportsDeviceTools = Boolean(deviceServer || session.supportsDeviceTools);
  const group = (name, title, titleEn, tokenCount, tools) => {
    const active = Array.isArray(session.injectionToolGroups)
      ? session.supportsDeviceTools && session.injectionToolGroups.includes(name)
      : supportsDeviceTools && (!hasToolDetails || hasTool(`${name}_`));
    return { id: `mcp.originrouter_device.${name}`, kind: "mcp_tool_group", title, titleEn,
      detail: `${name}_* (${tools})`, active, tier: "toggleable", estimatedTokens: active ? tokenCount : 0, reason: "" };
  };
  return [
    group("remote_env", "远程环境工具集", "Remote Environment Tools", 1250, 7),
    group("scheduled", "定时任务工具集", "Scheduled Task Tools", 620, 5),
    group("drive", "云盘工具集", "Cloud Drive Tools", 780, 7),
    { id: "mcp.originrouter_collab", kind: "mcp_tool_group", title: "多智能体协作工具", titleEn: "Collaboration Tools",
      detail: "", active: session.sessionKind === "collaboration", tier: "locked", estimatedTokens: 0, reason: "" },
    { id: "hooks.originrouter_sync", kind: "hooks", title: "审批与状态同步 Hooks", titleEn: "Approval & Sync Hooks",
      detail: "", active: session.attached === true, tier: "locked", estimatedTokens: 0, reason: "" },
    { id: "instructions.custom", kind: "instructions", title: "用户自定义追加指令", titleEn: "Custom Appended Instructions",
      detail: "", active: session.customInstructionsTokens > 0, tier: "user_defined",
      estimatedTokens: session.customInstructionsTokens || 0, reason: "" },
  ];
}

export async function buildSessionContextManifest(registry, sessionId, { deviceId, home, stateDir, scanner = scanStaticContext } = {}) {
  let session;
  try {
    session = registry.require(sessionId);
  } catch (error) {
    throw contextError(error.code === "agent_conversation_deleted" ? 410 : 404, "context_unavailable");
  }
  const runtime = normalizeRuntime(session.agent);
  const workspacePath = session.cwd || "";
  const inventory = await scanner(runtime, workspacePath, { home, stateDir });
  const wire = getProxySnapshot(sessionId);
  let contextUsage = session.contextUsage?.available ? session.contextUsage : null;
  const physicalWindow = Math.max(
    contextUsage?.maxTokens || 0,
    session.usage?.contextWindowTokens || 0,
  );
  if (wire && physicalWindow > 0 && contextUsage?.totalTokens > physicalWindow) {
    contextUsage = { ...contextUsage, maxTokens: null, windowUnreliable: true };
  }
  const metadata = session.contextMetadata || {};
  const runtimeTools = texts(metadata.tools);
  const toolNames = runtimeTools.filter((name) => !name.startsWith("mcp__"));
  const slashCommands = texts(metadata.slash_commands).map((name) => name.startsWith("/") ? name : `/${name}`);
  const mcpServers = mergeServers(inventory.mcpServers, [
    ...(Array.isArray(metadata.mcp_servers) ? metadata.mcp_servers : []),
    ...(Array.isArray(session.contextMcpStatus) ? session.contextMcpStatus : []),
  ], [...new Set([...runtimeTools, ...(wire?.wirePayloadPreview.toolNames || [])])]);
  const skills = [...inventory.skills];
  const knownSkills = new Set(skills.map(({ name }) => name));
  for (const name of texts(metadata.skills)) {
    if (!knownSkills.has(name)) skills.push({ name, description: "", path: "", provenance: "runtime" });
  }
  return {
    schemaVersion: 1, generatedAt: new Date().toISOString(), sessionId,
    deviceId: session.deviceId || deviceId || "",
    runtime, runtimeVersion: redactText(metadata.claude_code_version || session.contextRuntimeVersion),
    configMode: wire ? "managed_proxy" : (session.managed ? "managed" : "native"),
    workspacePath, wireSummary: wire?.wireSummary || { available: false }, contextUsage,
    originrouterInjections: injectionManifest(session, mcpServers),
    mcpServers,
    builtinTools: { provenance: "runtime", known: Array.isArray(metadata.tools), count: toolNames.length, names: toolNames },
    rules: inventory.rules.map(({ root, ...row }) => row),
    skills: skills.map(({ root, permittedSkillRoots, ...row }) => row),
    hooks: inventory.hooks, slashCommands,
    wirePayloadPreview: wire?.wirePayloadPreview || { available: false },
  };
}
