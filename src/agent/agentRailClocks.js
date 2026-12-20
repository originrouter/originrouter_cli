export function epochSeconds(value) {
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
  return Math.floor(typeof value !== "number" || timestamp >= 1e11 ? timestamp / 1000 : timestamp);
}

export function agentUserTurnAt(event, nowMs = Date.now()) {
  if (event?.userTurnStarted !== true || !["agent.task.started", "user.text"].includes(event.type)) return 0;
  return epochSeconds(event.lastTurnAt || event.createdAt) || Math.floor(nowMs / 1000);
}
