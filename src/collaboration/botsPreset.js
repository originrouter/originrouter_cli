const nodeId = /^[a-z][a-z0-9_-]{0,31}$/;
const supportedRuntimes = ["claude", "codex"];

export function checkedPreset(input) {
  const spec = input?.spec;
  if (!spec || spec.protocol_version !== "1" || !Array.isArray(spec.nodes) ||
      spec.nodes.length < 2 || spec.nodes.length > 8 || !Array.isArray(spec.edges) ||
      spec.edges.length > 32 || Buffer.byteLength(JSON.stringify(input)) > 16_384) {
    throw presetError("PRESET_INVALID", "Invalid Bots preset.");
  }
  const ids = new Set();
  const nodes = spec.nodes.map((node) => {
    if (typeof node?.node_id !== "string" || !nodeId.test(node.node_id) || ids.has(node.node_id) ||
        !supportedRuntimes.includes(node.preferred_runtime) ||
        !["ask", "read_only"].includes(node.permission_mode) ||
        typeof node.role_label !== "string" || !node.role_label.trim() ||
        typeof node.responsibility !== "string") {
      throw presetError("PRESET_INVALID", "Invalid Bots participant.");
    }
    ids.add(node.node_id);
    const device = node.device_preference || {};
    return {
      node_id: node.node_id, role_label: node.role_label.trim().slice(0, 64),
      responsibility: node.responsibility.trim().slice(0, 512),
      is_coordinator: node.is_coordinator === true,
      permission_mode: node.permission_mode, preferred_runtime: node.preferred_runtime,
      device_preference: {
        mode: ["current", "device_id", "other_online_device"].includes(device.mode) ? device.mode : "current",
        ...(device.mode === "device_id" ? { device_id: String(device.device_id || "").slice(0, 191) } : {}),
      },
    };
  });
  if (nodes.filter((node) => node.is_coordinator).length !== 1) {
    throw presetError("PRESET_INVALID", "The preset must have exactly one coordinator.");
  }
  const edges = spec.edges.map((edge) => {
    if (!ids.has(edge?.from) || !ids.has(edge?.to) || edge.from === edge.to ||
        !["dispatch", "report", "review", "rework"].includes(edge.kind)) {
      throw presetError("PRESET_INVALID", "Invalid Bots dependency.");
    }
    return { from: edge.from, to: edge.to, kind: edge.kind };
  });
  return {
    preset_id: String(input.preset_id || "").slice(0, 96),
    name: String(input.name || "").slice(0, 128),
    spec: { protocol_version: "1", topology_kind: String(spec.topology_kind || "custom").slice(0, 32), nodes, edges },
  };
}

function presetError(code, message) {
  return Object.assign(new Error(message), { code });
}

export async function resolvePresetParticipants(preset, input, runtime) {
  const overrides = input.preset_bindings || {};
  const needsDirectory = preset.spec.nodes.some((node) => node.device_preference.mode === "other_online_device"
    && !overrides[node.node_id]?.device_id);
  const directory = needsDirectory ? await runtime.configurationDeviceDirectory() : [];
  const requested = new Map();
  const coordinatorId = runtime.deviceId;
  const peers = directory.filter((item) => item.online === true &&
    (item.deviceId || item.device_id) !== coordinatorId);
  for (const node of preset.spec.nodes) {
    const overridesForRole = overrides[node.node_id] || {};
    const device = node.device_preference;
    const deviceId = overridesForRole.device_id || (node.is_coordinator || device.mode === "current"
      ? coordinatorId
      : device.mode === "device_id" ? device.device_id
        : peers.length === 1 ? (peers[0].deviceId || peers[0].device_id) : "");
    if (node.is_coordinator && deviceId !== coordinatorId) {
      throw presetError("PRESET_COORDINATOR_DEVICE", "The coordinator must run on the selected device.");
    }
    requested.set(node.node_id, { node, deviceId, overridesForRole });
  }
  const devices = new Map(await Promise.all([...new Set([
    ...[...requested.values()].map(({ deviceId }) => deviceId).filter(Boolean),
  ])].map(async (deviceId) => {
    try { return [deviceId, await runtime.capabilitiesForDevice(deviceId)]; }
    catch { return [deviceId, null]; }
  })));
  const offline = [...requested.values()].filter(({ deviceId }) => !devices.get(deviceId)).map(({ node }) => node.node_id);
  if (offline.length) {
    const error = presetError("PRESET_DEVICE_OFFLINE", `Select an online device for: ${offline.join(", ")}`);
    error.offline_nodes = offline;
    throw error;
  }
  return [...requested.values()].map(({ node, deviceId, overridesForRole }) => {
    const cap = devices.get(deviceId);
    const enabled = (cap.runtimes || []).filter(({ id, available }) => available && supportedRuntimes.includes(id));
    const wanted = overridesForRole.runtime || node.preferred_runtime;
    const defaultRuntime = cap.default_runtime || cap.device?.default_runtime;
    const selected = enabled.find(({ id }) => id === wanted) ||
      enabled.find(({ id }) => id === defaultRuntime) || enabled[0];
    if (!selected) throw presetError("PRESET_RUNTIME_UNAVAILABLE", `No supported runtime is installed for ${node.role_label}.`);
    const workspaces = (cap.trusted_workspaces || []).filter((workspace) => workspace.unattended_execution?.remote_eligible !== false);
    const reference = overridesForRole.workspace_id ||
      (deviceId === coordinatorId ? input.coordinator_workspace_reference : "") ||
      cap.default_workspace_id || cap.device?.default_workspace_path;
    const workspace = reference
      ? workspaces.find((item) => item.workspace_id === reference || item.canonical_path === reference)
      : workspaces.length === 1 ? workspaces[0] : null;
    if (!workspace) throw presetError("PRESET_WORKSPACE_REQUIRED", `Choose a trusted workspace for ${node.role_label}.`);
    return {
      participant_id: node.node_id, display_name: node.role_label, role_hint: node.responsibility,
      planner: node.is_coordinator, permission_profile: "manual",
      runtime: selected.id, device_id: deviceId, workspace_id: workspace.workspace_id,
    };
  });
}
