export const DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW = 400_000;
export const MIN_CLAUDE_AUTO_COMPACT_WINDOW = 100_000;
export const MAX_CLAUDE_AUTO_COMPACT_WINDOW = 1_000_000;

function claudeRuntimeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const DEFAULT_WORDS = new Set(["default", "auto"]);

export function parseClaudeAutoCompactWindow(
  value,
  { field = "auto_compact_window" } = {},
) {
  if (value === null || value === undefined) {
    return DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW;
  }
  if (typeof value === "boolean") {
    throw claudeRuntimeError(
      "INVALID_CLAUDE_RUNTIME",
      `${field} must be an integer between ${MIN_CLAUDE_AUTO_COMPACT_WINDOW} and ${MAX_CLAUDE_AUTO_COMPACT_WINDOW}.`,
    );
  }
  let parsed = null;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw claudeRuntimeError(
        "INVALID_CLAUDE_RUNTIME",
        `${field} must be an integer between ${MIN_CLAUDE_AUTO_COMPACT_WINDOW} and ${MAX_CLAUDE_AUTO_COMPACT_WINDOW}.`,
      );
    }
    parsed = value;
  } else if (typeof value === "string") {
    const text = value.trim().replaceAll(",", "").toLowerCase();
    if (!text || DEFAULT_WORDS.has(text)) {
      return DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW;
    }
    if (/^\d+$/.test(text)) {
      parsed = Number.parseInt(text, 10);
    } else {
      const match = text.match(/^(\d+(?:\.\d+)?)\s*([km])$/);
      if (!match) {
        throw claudeRuntimeError(
          "INVALID_CLAUDE_RUNTIME",
          `Invalid ${field} '${value}'. Use a token count between 100K and 1M (e.g. 400K, 800K, 1M).`,
        );
      }
      const amount = Number(match[1]);
      const multiplier = match[2] === "m" ? 1_000_000 : 1_000;
      if (!Number.isFinite(amount)) {
        throw claudeRuntimeError(
          "INVALID_CLAUDE_RUNTIME",
          `Invalid ${field} '${value}'.`,
        );
      }
      parsed = Math.round(amount * multiplier);
    }
  } else {
    throw claudeRuntimeError(
      "INVALID_CLAUDE_RUNTIME",
      `${field} must be an integer between ${MIN_CLAUDE_AUTO_COMPACT_WINDOW} and ${MAX_CLAUDE_AUTO_COMPACT_WINDOW}.`,
    );
  }

  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_CLAUDE_AUTO_COMPACT_WINDOW
    || parsed > MAX_CLAUDE_AUTO_COMPACT_WINDOW
  ) {
    throw claudeRuntimeError(
      "INVALID_CLAUDE_RUNTIME",
      `${field} must be between ${MIN_CLAUDE_AUTO_COMPACT_WINDOW} and ${MAX_CLAUDE_AUTO_COMPACT_WINDOW} tokens.`,
    );
  }
  return parsed;
}

function coerceStoredWindow(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  try {
    return parseClaudeAutoCompactWindow(value);
  } catch {
    return fallback;
  }
}

export function claudeRuntimeFromConfig(config) {
  const raw = config?.agent?.claude;
  const autoCompactWindow = coerceStoredWindow(
    raw?.autoCompactWindow ?? raw?.auto_compact_window,
    DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
  );
  return { autoCompactWindow };
}

export function claudeRuntimeSnapshotFromConfig(config) {
  const runtime = claudeRuntimeFromConfig(config);
  return {
    configured: true,
    auto_compact_window: runtime.autoCompactWindow,
    default_auto_compact_window: DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
    min_auto_compact_window: MIN_CLAUDE_AUTO_COMPACT_WINDOW,
    max_auto_compact_window: MAX_CLAUDE_AUTO_COMPACT_WINDOW,
  };
}

export function setClaudeRuntime(config, payload = {}) {
  const existing = claudeRuntimeFromConfig(config);
  const hasWindow = Object.prototype.hasOwnProperty.call(payload, "autoCompactWindow")
    || Object.prototype.hasOwnProperty.call(payload, "auto_compact_window");
  const rawWindow = Object.prototype.hasOwnProperty.call(payload, "auto_compact_window")
    ? payload.auto_compact_window
    : payload.autoCompactWindow;

  const autoCompactWindow = hasWindow
    ? parseClaudeAutoCompactWindow(rawWindow, { field: "auto_compact_window" })
    : existing.autoCompactWindow;

  return {
    ...(config || {}),
    agent: {
      ...(config?.agent || {}),
      claude: {
        ...(config?.agent?.claude || {}),
        autoCompactWindow,
      },
    },
  };
}

export function resetClaudeRuntime(config) {
  return setClaudeRuntime(config, {
    auto_compact_window: DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
  });
}
