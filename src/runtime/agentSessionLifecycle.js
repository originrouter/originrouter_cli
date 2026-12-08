export const DEFAULT_IDLE_STOP_AFTER_HOURS = 72;
export const DEFAULT_IDLE_DELETE_AFTER_HOURS = 0;
export const MIN_LIFECYCLE_HOURS = 1;
export const MAX_LIFECYCLE_HOURS = 8760; // 365 days

function lifecycleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const DISABLED_WORDS = new Set(["never", "off", "none", "disabled", "false", "0"]);

export function parseLifecycleDurationHours(value, { field = "duration" } = {}) {
  if (value === null || value === undefined) {
    throw lifecycleError("INVALID_SESSION_LIFECYCLE", `${field} is required.`);
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > MAX_LIFECYCLE_HOURS) {
      throw lifecycleError(
        "INVALID_SESSION_LIFECYCLE",
        `${field} must be 0 (never) or an integer between ${MIN_LIFECYCLE_HOURS} and ${MAX_LIFECYCLE_HOURS} hours.`,
      );
    }
    return value;
  }
  const text = String(value).trim().toLowerCase();
  if (!text || DISABLED_WORDS.has(text)) return 0;

  if (/^\d+$/.test(text)) {
    const hours = Number.parseInt(text, 10);
    if (hours === 0) return 0;
    if (hours < MIN_LIFECYCLE_HOURS || hours > MAX_LIFECYCLE_HOURS) {
      throw lifecycleError(
        "INVALID_SESSION_LIFECYCLE",
        `${field} must be between ${MIN_LIFECYCLE_HOURS} and ${MAX_LIFECYCLE_HOURS} hours.`,
      );
    }
    return hours;
  }

  const match = text.match(/^(\d+)\s*(h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/);
  if (!match) {
    throw lifecycleError(
      "INVALID_SESSION_LIFECYCLE",
      `Invalid ${field} '${value}'. Use hours/days like 12h, 3d, 30d, or never.`,
    );
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2];
  if (amount === 0) return 0;
  const multiplier = unit.startsWith("w") ? 168 : unit.startsWith("d") ? 24 : 1;
  const hours = amount * multiplier;
  if (hours < MIN_LIFECYCLE_HOURS || hours > MAX_LIFECYCLE_HOURS) {
    throw lifecycleError(
      "INVALID_SESSION_LIFECYCLE",
      `${field} must be between ${MIN_LIFECYCLE_HOURS}h and ${MAX_LIFECYCLE_HOURS}h (365d).`,
    );
  }
  return hours;
}

function coerceStoredHours(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  try {
    return parseLifecycleDurationHours(value);
  } catch {
    return fallback;
  }
}

export function agentSessionLifecycleFromConfig(config) {
  const raw = config?.agent?.lifecycle;
  const idleStopAfterHours = coerceStoredHours(
    raw?.idleStopAfterHours ?? raw?.idle_stop_after_hours,
    DEFAULT_IDLE_STOP_AFTER_HOURS,
  );
  let idleDeleteAfterHours = coerceStoredHours(
    raw?.idleDeleteAfterHours ?? raw?.idle_delete_after_hours,
    DEFAULT_IDLE_DELETE_AFTER_HOURS,
  );
  if (
    idleStopAfterHours > 0
    && idleDeleteAfterHours > 0
    && idleDeleteAfterHours < idleStopAfterHours
  ) {
    idleDeleteAfterHours = idleStopAfterHours;
  }
  return {
    idleStopAfterHours,
    idleDeleteAfterHours,
  };
}

export function agentSessionLifecycleSnapshotFromConfig(config) {
  const lifecycle = agentSessionLifecycleFromConfig(config);
  return {
    configured: true,
    idle_stop_after_hours: lifecycle.idleStopAfterHours,
    idle_delete_after_hours: lifecycle.idleDeleteAfterHours,
  };
}

export function setAgentSessionLifecycle(config, payload = {}) {
  const existing = agentSessionLifecycleFromConfig(config);
  const hasStop = Object.prototype.hasOwnProperty.call(payload, "idleStopAfterHours")
    || Object.prototype.hasOwnProperty.call(payload, "idle_stop_after_hours");
  const hasDelete = Object.prototype.hasOwnProperty.call(payload, "idleDeleteAfterHours")
    || Object.prototype.hasOwnProperty.call(payload, "idle_delete_after_hours");

  const idleStopAfterHours = hasStop
    ? parseLifecycleDurationHours(
        payload.idleStopAfterHours ?? payload.idle_stop_after_hours,
        { field: "idle_stop_after_hours" },
      )
    : existing.idleStopAfterHours;

  const idleDeleteAfterHours = hasDelete
    ? parseLifecycleDurationHours(
        payload.idleDeleteAfterHours ?? payload.idle_delete_after_hours,
        { field: "idle_delete_after_hours" },
      )
    : existing.idleDeleteAfterHours;

  if (
    idleStopAfterHours > 0
    && idleDeleteAfterHours > 0
    && idleDeleteAfterHours < idleStopAfterHours
  ) {
    throw lifecycleError(
      "SESSION_LIFECYCLE_DELETE_BEFORE_STOP",
      "Auto-delete duration must be greater than or equal to auto-stop duration.",
    );
  }

  return {
    ...(config || {}),
    agent: {
      ...(config?.agent || {}),
      lifecycle: {
        idleStopAfterHours,
        idleDeleteAfterHours,
      },
    },
  };
}

export function resetAgentSessionLifecycle(config) {
  return setAgentSessionLifecycle(config, {
    idleStopAfterHours: DEFAULT_IDLE_STOP_AFTER_HOURS,
    idleDeleteAfterHours: DEFAULT_IDLE_DELETE_AFTER_HOURS,
  });
}

export function formatLifecycleDuration(hours) {
  if (!hours || hours <= 0) return "never";
  if (hours % 24 === 0) return `${hours / 24}d`;
  return `${hours}h`;
}
