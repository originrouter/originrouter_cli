export const UPDATE_MODES = Object.freeze(["auto", "manual", "off"]);
export const UPDATE_CHANNELS = Object.freeze(["stable", "beta"]);
export const DEFAULT_UPDATE_MODE = "manual";
export const DEFAULT_UPDATE_CHANNEL = "stable";

export function normalizeUpdateMode(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "prompt") return "manual";
  return UPDATE_MODES.includes(value) ? value : null;
}

function normalizeUpdateChannel(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  return UPDATE_CHANNELS.includes(value) ? value : null;
}

export function updateModeFromConfig(config) {
  return normalizeUpdateMode(config?.updates?.mode) ?? DEFAULT_UPDATE_MODE;
}

export function updateChannelFromConfig(config) {
  return normalizeUpdateChannel(config?.updates?.channel) ?? DEFAULT_UPDATE_CHANNEL;
}

export function setUpdateConfig(config, { mode, channel }) {
  const nextMode = mode === undefined ? updateModeFromConfig(config) : normalizeUpdateMode(mode);
  const nextChannel = channel === undefined ? updateChannelFromConfig(config) : normalizeUpdateChannel(channel);
  if (!nextMode) throw new Error("Update mode must be auto, manual, or off.");
  if (!nextChannel) throw new Error("Update channel must be stable or beta.");
  return {
    ...config,
    updates: { ...config?.updates, mode: nextMode, channel: nextChannel },
  };
}

export function setUpdateMode(config, mode) {
  return setUpdateConfig(config, { mode: mode ?? null });
}

export function setUpdateChannel(config, channel) {
  return setUpdateConfig(config, { channel: channel ?? null });
}
