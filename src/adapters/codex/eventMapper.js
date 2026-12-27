import { attachmentDataUrl } from "../../attachments/transcriptAttachments.js";
import { displaySafeToolInput } from "../../runtime/displaySafeToolInput.js";
import { contextCompactionEvent } from "../../agent/slashCommands.js";

function safeText(value, maxLength = 4096) {
  return String(value || "").slice(0, maxLength);
}

export function mapCodexAssistantText(value) {
  const raw = String(value || "");
  let containedPrivateThinking = false;
  const visible = raw.replace(/<think>[\s\S]*?<\/think>/gi, () => {
    containedPrivateThinking = true;
    return "";
  }).trim();
  return [
    ...(containedPrivateThinking
      ? [{ type: "agent.thinking", provider: "codex", text: "" }]
      : []),
    ...(visible
      ? [{ type: "agent.text", provider: "codex", text: visible }]
      : []),
  ];
}

function activity(
  activityType,
  summary,
  detail = "",
  metadata = {},
  { visibility = "timeline", eventId } = {},
) {
  return {
    type: "agent.activity",
    provider: "codex",
    activity: activityType,
    visibility,
    summary: safeText(summary, 512),
    detail: safeText(detail, 4096),
    metadata: displaySafeToolInput(metadata),
    ...(eventId ? { eventId } : {}),
  };
}

function toolNameForItem(item) {
  if (item.type === "mcpToolCall") return `${item.server || "MCP"}/${item.tool || "tool"}`;
  if (item.type === "dynamicToolCall") return item.tool || "dynamic tool";
  if (item.type === "collabAgentToolCall") return item.tool || "collaboration";
  if (item.type === "webSearch") return "web search";
  if (item.type === "imageView") return "image view";
  if (item.type === "imageGeneration") return "image generation";
  if (item.type === "sleep") return "wait";
  return item.type || "tool";
}

function extractMcpResultText(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result.content)) {
    const texts = result.content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.value || ""))
      .filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  if (result.structuredContent !== undefined) {
    try { return JSON.stringify(result.structuredContent); } catch {}
  }
  try { return JSON.stringify(result); } catch { return ""; }
}

function mapCodexThreadItem(method, item = {}) {
  const completed = method === "item/completed";
  const lifecycleId = safeText(item.id, 195);
  const lifecyclePhase = completed ? "completed" : "started";
  if (item.type === "reasoning") {
    if (!completed) return [];
    const summary = Array.isArray(item.summary) ? item.summary.join("\n") : "";
    return summary ? [{
      type: "agent.thinking",
      provider: "codex",
      text: safeText(summary, 16_384),
      eventId: lifecycleId ? `codex_item_${lifecycleId}_completed` : undefined,
    }] : [];
  }
  if (item.type === "plan") {
    return [{
      type: "plan.updated",
      provider: "codex",
      summary: completed ? "Codex produced a plan" : "Codex is preparing a plan",
      detail: safeText(item.text, 16_384),
      phase: completed ? "completed" : "started",
      lifecycleId,
      eventId: lifecycleId
        ? `codex_item_${lifecycleId}_${lifecyclePhase}`
        : undefined,
    }];
  }
  if (item.type === "contextCompaction") {
    return [contextCompactionEvent("codex", lifecyclePhase, {
      operationId: lifecycleId ? `codex_compact_${lifecycleId}` : undefined,
      eventId: lifecycleId ? `codex_item_${lifecycleId}_${lifecyclePhase}` : undefined,
    })];
  }
  if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") {
    if (!completed) return [];
    return [{
      type: item.type === "enteredReviewMode" ? "review.started" : "review.completed",
      provider: "codex",
      summary: item.type === "enteredReviewMode"
        ? "Codex entered review mode"
        : "Codex exited review mode",
      detail: safeText(item.review, 16_384),
      lifecycleId,
      eventId: lifecycleId
        ? `codex_item_${lifecycleId}_${lifecyclePhase}`
        : undefined,
    }];
  }
  if (item.type === "subAgentActivity") {
    const kind = safeText(item.kind || "updated", 32).toLowerCase();
    const subagentLifecycleId = safeText(item.agentThreadId || item.id, 195);
    const event = {
      type: `agent.subagent.${kind}`,
      provider: "codex",
      summary: `Codex subagent ${kind}`,
      lifecycleId: subagentLifecycleId,
      eventId: lifecycleId
        ? `codex_item_${lifecycleId}_${lifecyclePhase}`
        : undefined,
      metadata: displaySafeToolInput({
        kind,
        agent_thread_id: item.agentThreadId,
        agent_path: item.agentPath,
      }),
    };
    event.agentId = safeText(item.agentThreadId, 195);
    event.delegationId = safeText(item.agentThreadId, 195);
    event.delegationDetected = true;
    return [event];
  }
  if (item.type === "hookPrompt") {
    return [activity("hook_prompt", "Codex hook supplied additional context", "", {
      fragment_count: Array.isArray(item.fragments) ? item.fragments.length : 0,
    })];
  }
  if ([
    "mcpToolCall",
    "dynamicToolCall",
    "collabAgentToolCall",
    "webSearch",
    "imageView",
    "imageGeneration",
    "sleep",
  ].includes(item.type)) {
    const tool = toolNameForItem(item);
    const waitInput = item.type === "sleep" ? displaySafeToolInput({
      duration_ms: item.durationMs ?? item.duration_ms,
      seconds: item.seconds,
      until: item.until ?? item.wakeAt ?? item.wake_at,
      reason: item.reason ?? item.message,
    }) : null;
    if (!completed) {
      return [{
        type: "agent.tool_call.start",
        provider: "codex",
        callId: item.id,
        tool,
        input: waitInput ?? displaySafeToolInput({
          arguments: item.arguments,
          query: item.query,
          action: item.action,
          model: item.model,
          receiver_count: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.length : undefined,
        }),
        eventId: lifecycleId ? `codex_item_${lifecycleId}_started` : undefined,
      }];
    }
    const resultText = item.error?.message || extractMcpResultText(item.result) || item.status || "completed";
    return [{
      type: "agent.tool_call.end",
      provider: "codex",
      callId: item.id,
      tool,
      ...(waitInput ? { input: waitInput } : {}),
      content: safeText(resultText, 4096),
      isError: item.success === false || ["failed", "declined", "error"].includes(String(item.status || "").toLowerCase()),
      eventId: lifecycleId ? `codex_item_${lifecycleId}_completed` : undefined,
    }];
  }
  return [];
}

export function mapCodexNotification(method, params = {}) {
  const highFrequency = new Set([
    "item/agentMessage/delta",
    "item/plan/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta",
    "item/commandExecution/outputDelta",
    "item/commandExecution/terminalInteraction",
    "item/fileChange/outputDelta",
    "item/fileChange/patchUpdated",
    "command/exec/outputDelta",
    "process/outputDelta",
    "thread/realtime/transcript/delta",
    "thread/realtime/outputAudio/delta",
  ]);
  if (highFrequency.has(method)) return [];

  if (method === "item/started" || method === "item/completed") {
    return mapCodexThreadItem(method, params.item || {}).map(event =>
      params.item?.type === "contextCompaction" && params.turnId
        ? { ...event, nativeTurnId: params.turnId } : event);
  }
  if (method === "turn/plan/updated") {
    const plan = (Array.isArray(params.plan) ? params.plan : []).slice(0, 100).map((step) => ({
      step: safeText(step?.step, 1024),
      status: safeText(step?.status, 32),
    }));
    return [{
      type: "plan.updated",
      provider: "codex",
      summary: "Codex plan updated",
      detail: safeText(params.explanation, 4096),
      plan,
      lifecycleId: safeText(params.turnId, 195),
    }];
  }
  if (method === "thread/compacted") {
    const turnId = safeText(params.turnId, 195);
    const operationId = turnId ? `codex_compact_turn_${turnId}` : undefined;
    return [contextCompactionEvent("codex", "completed", {
      operationId, eventId: operationId, nativeTurnId: turnId || undefined,
      compactionFallback: true,
    })];
  }
  if (method === "thread/status/changed") {
    const state = params.status?.type || params.status || "unknown";
    return [{
      type: "agent.adapter.status",
      provider: "codex",
      state: safeText(state, 64),
      message: `Codex thread status: ${safeText(state, 64)}`,
    }];
  }
  if (method === "thread/settings/updated") {
    const settings = params.threadSettings || {};
    return [activity("settings_applied", "Codex session settings updated", "", {
      model: settings.model,
      model_provider_id: settings.modelProvider ?? settings.modelProviderId,
      approval_policy: settings.approvalPolicy,
      reasoning_effort: settings.effort ?? settings.reasoningEffort,
      service_tier: settings.serviceTier,
      collaboration_mode: settings.collaborationMode?.mode,
    }, { visibility: "diagnostic" })];
  }
  if (method === "hook/started" || method === "hook/completed") {
    const run = params.run || {};
    return [activity("hook", `Codex hook ${run.eventName || "hook"} ${method.endsWith("started") ? "started" : "completed"}`, "", {
      hook_id: run.id,
      event_name: run.eventName,
      status: run.status,
      duration_ms: run.durationMs,
      execution_mode: run.executionMode,
      handler_type: run.handlerType,
    }, {
      visibility: "diagnostic",
      eventId: run.id ? `codex_hook_${run.id}` : undefined,
    })];
  }
  if (method === "item/mcpToolCall/progress") {
    return [activity("tool_progress", "Codex MCP tool is running", params.message, {
      item_id: params.itemId,
    }, {
      eventId: params.itemId ? `codex_mcp_progress_${params.itemId}` : undefined,
    })];
  }
  if (method === "item/autoApprovalReview/started" || method === "item/autoApprovalReview/completed") {
    return [activity("approval_review", `Codex automatic approval review ${method.endsWith("started") ? "started" : "completed"}`, "", {
      review_id: params.reviewId,
      target_item_id: params.targetItemId,
      status: params.review?.status,
      risk_level: params.review?.riskLevel,
    }, {
      visibility: "diagnostic",
      eventId: params.reviewId ? `codex_approval_review_${params.reviewId}` : undefined,
    })];
  }
  if (method === "model/rerouted") {
    return [activity("model_rerouted", "Codex switched models", safeText(params.reason, 1024), {
      from_model: params.fromModel,
      to_model: params.toModel,
    }, { visibility: "status" })];
  }
  if (method === "mcpServer/startupStatus/updated" || method === "mcpServer/oauthLogin/completed") {
    return [activity("mcp_status", "Codex MCP server status changed", safeText(params.error, 1024), {
      server: params.serverName || params.name,
      status: params.status,
      success: params.success,
    }, { visibility: "diagnostic" })];
  }
  if (method === "error" || method === "thread/realtime/error") {
    const error = params.error || params;
    return [{
      type: "agent.adapter.status",
      provider: "codex",
      state: "error",
      message: safeText(error.message || error, 512),
    }];
  }
  if (method === "turn/diff/updated") {
    return [activity("diff_updated", "Codex updated the current file diff", "", {
      turn_id: params.turnId,
      diff_bytes: Buffer.byteLength(String(params.diff || ""), "utf8"),
    }, {
      visibility: "diagnostic",
      eventId: params.turnId ? `codex_diff_${params.turnId}` : undefined,
    })];
  }
  if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
    return [activity("goal", method.endsWith("cleared") ? "Codex goal cleared" : "Codex goal updated", "", {
      status: params.goal?.status,
      tokens_used: params.goal?.tokensUsed,
      token_budget: params.goal?.tokenBudget,
      time_used_seconds: params.goal?.timeUsedSeconds,
    }, { visibility: "status" })];
  }
  if (method === "account/rateLimits/updated") {
    return [activity(
      "rate_limit",
      "Codex rate limit status changed",
      "",
      {},
      { visibility: "diagnostic" },
    )];
  }
  // Preserve the upstream response boundary for usage/telemetry consumers.
  // It is diagnostic-only and therefore never becomes a conversation row.
  if (method === "response.completed") {
    const response = params.response || params;
    return [activity(
      "gateway_response",
      "Codex response completed",
      "",
      { response_id: response.id || response.response_id },
      { visibility: "diagnostic" },
    )];
  }
  // Unknown app-server notifications are forward-compatibility transport
  // details, not user-visible conversation messages. New meaningful methods
  // must be mapped explicitly above once their payload contract is known.
  return [];
}

function mapCodexAppServerEventInternal(message, isMainThread) {
  const type = message?.type;
  if (!type) return [];

  if (type === "agent_message") {
    return mapCodexAssistantText(message.message);
  }

  if (type === "token_count") {
    const total = message.total || message.info?.total || message.info || message;
    const last = message.last || message.info?.last || message.info?.last_token_usage || {};
    const totalTokens = Number(
      total.totalTokens ?? total.total_tokens
      ?? (Number(total.inputTokens ?? total.input_tokens ?? 0)
        + Number(total.outputTokens ?? total.output_tokens ?? 0)),
    );
    const lastTokens = Number(
      last.totalTokens ?? last.total_tokens
      ?? (Number(last.inputTokens ?? last.input_tokens ?? 0)
        + Number(last.outputTokens ?? last.output_tokens ?? 0)),
    );
    const active = Object.keys(last).length > 0 ? last : total;
    const inputTokens = Math.max(0, Number(active.inputTokens ?? active.input_tokens ?? 0) || 0);
    const outputTokens = Math.max(0, Number(active.outputTokens ?? active.output_tokens ?? 0) || 0);
    const cachedInputTokens = Math.max(0, Number(active.cachedInputTokens ?? active.cached_input_tokens ?? 0) || 0);
    const reasoningTokens = Math.max(0, Number(active.reasoningOutputTokens ?? active.reasoning_output_tokens ?? 0) || 0);
    const modelContextWindow = Number(message.modelContextWindow ?? message.model_context_window ??
      message.info?.modelContextWindow ?? message.info?.model_context_window);
    const lastInput = last.inputTokens ?? last.input_tokens;
    const cacheRead = Math.min(inputTokens, cachedInputTokens);
    const cacheWrite = Number(last.cacheWriteInputTokens ?? last.cache_write_input_tokens);
    return [{
      type: "agent.usage",
      provider: "codex",
      sampledTokens: Math.max(0, Number.isFinite(lastTokens) && lastTokens > 0 ? lastTokens : totalTokens),
      tokenUsage: {
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadInputTokens: cachedInputTokens,
      },
      amountMicros: null,
      currency: null,
      costSource: "unsupported",
      ...(isMainThread && Number.isSafeInteger(lastInput) && lastInput >= 0 ? {
        contextUsedTokens: lastInput,
        contextWindowTokens: Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0
          ? modelContextWindow : null,
        lastCacheReadTokens: cacheRead,
        lastUncachedInputTokens: lastInput - cacheRead,
        lastCacheWriteTokens: Number.isSafeInteger(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0,
      } : {}),
    }];
  }

  if (type === "agent_reasoning" || type === "agent_reasoning_delta") {
    return [{ type: "agent.thinking", provider: "codex", text: message.text || message.delta || "" }];
  }

  if (type === "exec_command_begin") {
    return [{
      type: "agent.tool_call.start",
      provider: "codex",
      tool: "exec",
      callId: message.call_id || message.id || message.command,
      input: { command: message.command, cwd: message.cwd },
    }];
  }

  if (type === "exec_command_end") {
    const exitCodeNum = message.exit_code == null ? null : Number(message.exit_code);
    const statusLower = String(message.status || "").toLowerCase();
    return [{
      type: "agent.tool_call.end",
      provider: "codex",
      callId: message.call_id || message.id,
      content: message.output || message.error || "",
      isError: Boolean(message.error)
        || (exitCodeNum !== null && Number.isFinite(exitCodeNum) && exitCodeNum !== 0)
        || ["failed", "declined", "error"].includes(statusLower),
    }];
  }

  if (type === "patch_apply_begin") {
    return [{
      type: "agent.tool_call.start",
      provider: "codex",
      tool: "patch",
      callId: message.call_id || message.id || "patch",
      input: { changes: message.changes },
    }];
  }

  if (type === "patch_apply_end") {
    const statusLower = String(message.status || "").toLowerCase();
    const isError = typeof message.success === "boolean"
      ? !message.success
      : ["failed", "declined", "error"].includes(statusLower);
    const hasChanges = Array.isArray(message.changes)
      ? message.changes.length > 0
      : Boolean(message.changes && typeof message.changes === "object" && Object.keys(message.changes).length > 0);
    return [{
      type: "agent.tool_call.end",
      provider: "codex",
      callId: message.call_id || message.id || "patch",
      ...(hasChanges ? { tool: "patch", input: { changes: message.changes } } : {}),
      content: message.stdout || message.stderr || "",
      isError,
    }];
  }

  if (type === "task_started") {
    return [{
      type: "agent.task.started",
      provider: "codex",
      id: message.turn_id || message.id,
    }];
  }

  if (type === "task_complete") {
    const error = safeText(message.error?.message || message.error, 2048);
    return [{
      type: "agent.task.complete",
      provider: "codex",
      id: message.turn_id || message.id,
      status: error ? "failed" : message.status || "complete",
      ...(error ? { isError: true, error, message: error } : {}),
      ...(message.code ? { code: safeText(message.code, 96) } : {}),
    }];
  }

  if (type === "turn_aborted") {
    return [{
      type: "agent.task.aborted",
      provider: "codex",
      id: message.turn_id || message.id,
      error: message.error,
    }];
  }

  // Stage 8.1: app-server ready signal. Emitted by CodexAppServerClient
  // after a successful initialize handshake. Maps to agent.ready so the
  // relay can flip UI state from "connecting" to "ready".
  if (type === "codex.initialized") {
    return [{
      type: "agent.ready",
      provider: "codex",
      message: "Codex app-server session is ready.",
    }];
  }

  // Approval timeout. The five-minute remote decision window
  // resolves the underlying Codex request with decline and surfaces this
  // event so the relay can drop the pending permission card with
  // reason: "timeout".
  if (type === "codex.approval.timeout") {
    return [{
      type: "agent.permission.resolved",
      provider: "codex",
      callId: message.callId,
      decision: "denied",
      reason: "timeout",
    }];
  }

  // Stage 8.4: app-server process exit. The client emits a structured
  // event with code/signal; we render it as `agent.adapter.status`
  // with `state: "exited"`. The CodexAdapter (beforeStart) also uses
  // this raw event type to clean up its pendingApprovals map — see
  // src/adapters/codexAdapter.js.
  if (type === "codex.app_server.exit") {
    return [{
      type: "agent.adapter.status",
      provider: "codex",
      appServerAvailable: false,
      state: "exited",
      code: message.code ?? null,
      signal: message.signal ?? null,
    }];
  }

  // Stage 8.4: SIGTERM → SIGKILL escalation fired. Distinct from a
  // graceful exit so the relay can flag the session as abnormal.
  if (type === "codex.app_server.force_kill") {
    return [{
      type: "agent.adapter.status",
      provider: "codex",
      appServerAvailable: false,
      state: "force_killed",
    }];
  }

  if (type === "codex.notification") {
    return mapCodexNotification(message.method, message.params);
  }

  return [{ type: "agent.raw", provider: "codex", event: message }];
}

// Preserve an explicitly supplied gateway response id without treating turn,
// item, or local event ids as gateway ids.
function gatewayResponseId(message) {
  const candidates = [
    message?.gateway_response_id,
    message?.gatewayResponseId,
    message?.response_id,
    message?.responseId,
    message?.response?.id,
    message?.response?.response_id,
    message?.result?.id,
    message?.result?.response_id,
    message?.params?.gateway_response_id,
    message?.params?.gatewayResponseId,
    message?.params?.response_id,
    message?.params?.responseId,
    message?.params?.response?.id,
  ];
  return candidates.find((value) => typeof value === "string" && value.trim()) || null;
}

export function mapCodexAppServerEvent(message, { isMainThread = true } = {}) {
  const events = mapCodexAppServerEventInternal(message, isMainThread);
  const responseId = gatewayResponseId(message);
  return responseId
    ? events.map((event) => ({ ...event, gatewayResponseId: responseId }))
    : events;
}

export function mapCodexApprovalRequest(request) {
  const params = request.params || request.input || request;
  const callId = request.callId || params.callId || params.call_id || params.approvalId || params.itemId || params.id || `${request.method}-${Date.now()}`;
  const tool = request.type || (request.method?.includes("patch") || request.method?.includes("fileChange") ? "patch" : "exec");
  return {
    type: "agent.permission.request.detected",
    provider: "codex",
    callId,
    tool,
    input: {
      ...params,
      command: request.command || params.command,
      cwd: request.cwd || params.cwd,
      reason: request.reason || params.reason,
      fileChanges: request.fileChanges || params.fileChanges,
      serverName: request.serverName || params.serverName,
      message: request.message || params.message,
    },
    resolution: {
      eventType: "agent.permission.resolve",
      decisions: ["approved", "approved_for_session", "denied", "abort"],
    },
  };
}

export function codexMessageAttachmentInputs(payload, item) {
  const paths = Array.isArray(payload.local_images) ? payload.local_images.slice(0, 8) : [];
  const inline = [];
  for (const part of Array.isArray(item?.content) ? item.content : []) {
    if (part?.type === "localImage" || part?.type === "LocalImage" || part?.type === "local_image") paths.push(part.path);
    if (part?.type === "input_image" || part?.type === "image" || part?.type === "Image") {
      const data = part.image_url || part.url;
      if (attachmentDataUrl(data)) inline.push(data);
    }
    if (paths.length + inline.length >= 16) break;
  }
  return { paths, inline };
}
