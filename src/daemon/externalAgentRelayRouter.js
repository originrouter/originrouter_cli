import { deviceMaintenanceOperations } from "../runtime/deviceMaintenance.js";
import { extensionBridgeTypes, providerBridgeTypes } from "../extensions/bridgeTypes.js";
import { buildSessionContextManifest } from "../context/sessionContextManifest.js";
import { readContextFile, sessionContextErrorReason } from "../context/staticScanner.js";
import { agyPromptContent } from "../adapters/agy/acpContent.js";
import { attachmentRefForClient } from "../attachments/sessionAttachmentStore.js";
import { materializeIncomingAttachments } from "../attachments/ossAttachmentTransfer.js";
import { nativeSubagentOperation } from "../agent/nativeSubagents.js";
import { resolveSessionConversationFile, sessionEngineFor } from "../rewind/conversationFileResolver.js";
/** The code the App recognises for "this device does not have the session yet". */
export const SESSION_NOT_REGISTERED = "session_not_registered";
const TRANSCRIPT_PENDING = "transcript_pending";
// The daemon knows the run but its process is gone. Distinct from
// `session_not_registered`, which means the daemon never heard of it and may
// still learn of it; a detached run is terminal for commands.
export const SESSION_DETACHED = "session_detached";

const DIRECT_APP_EVENT_TYPES = new Set([
  "agent.interaction.requested",
  "agent.interaction.result",
  "agent.message.result",
]);

const SESSION_COMMAND_TYPES = new Set([
  "agent.message",
  "agent.command",
  "terminal.input",
  "terminal.resize",
  "terminal.interrupt",
  "agent.interaction.resolve",
  "agent.mode.set",
  "agent.model.set",
  "agent.effort.set",
  "agent.autonomy.set",
  "session.stop",
]);

function withoutUndefined(value) {
  if (Array.isArray(value)) {
    return value.map((item) => item === undefined ? null : withoutUndefined(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, withoutUndefined(item)]),
    );
  }
  return value;
}

export class ExternalAgentRelayRouter {
  constructor({ registry, relayClient, targetDeviceForSession = null, isCollaborationSession = null, attachmentTransfers = null, usageIndexer = null, catalog = null, deviceId = "", stateDir }) {
    this.registry = registry;
    this.relayClient = relayClient;
    this.targetDeviceForSession = targetDeviceForSession;
    this.isCollaborationSession = isCollaborationSession;
    this.attachmentTransfers = attachmentTransfers;
    this.usageIndexer = usageIndexer;
    this.catalog = catalog;
    this.deviceId = deviceId;
    this.stateDir = stateDir;
  }

  async handle(payload) {
    if (!payload || typeof payload !== "object") return false;
    const reply = (type, result) => {
      const replySessionId = payload.__originrouterE2eeSessionId;
      if (!replySessionId) return this.relayClient.send(type, result);
      return this.relayClient.send(type, {
        ...result,
        targetDeviceId: payload.__originrouterSourceDeviceId,
      }, { replySessionId });
    };

    if (Object.hasOwn(deviceMaintenanceOperations, payload.type)) {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (payload.__originrouterTeamGrant) {
          throw Object.assign(new Error(), { code: "device_maintenance_owner_only" });
        }
        if (deviceMaintenanceOperations[payload.type].loopbackOnly) {
          throw Object.assign(new Error(), { code: "workspace_forward_requires_loopback" });
        }
        if (!this.deviceMaintenance) throw Object.assign(new Error(), { code: "unsupported" });
        result.data = await this.deviceMaintenance(payload.type, payload);
        result.ok = true;
      } catch (error) {
        result.reason = error.code || "device_maintenance_unavailable";
        result.error = result.reason;
      }
      await reply(deviceMaintenanceOperations[payload.type].response, result);
      return true;
    }

    if (extensionBridgeTypes.includes(payload.type) && !payload.type.endsWith(".result")) {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (payload.__originrouterTeamGrant) {
          throw Object.assign(new Error(), { code: "extensions_owner_only", statusCode: 403 });
        }
        if (!this.extensionService) throw Object.assign(new Error(), { code: "unsupported", statusCode: 404 });
        const { type, ...input } = payload;
        result.data = await this.extensionService.handle(
          type.slice("local_control.extensions.".length),
          input,
          { remote: true, sourceDeviceId: payload.__originrouterSourceDeviceId },
        );
        result.ok = true;
      } catch (error) {
        result.error = error.statusCode ? error.code : "extension_operation_failed";
        result.reason = result.error;
      }
      await reply("local_control.extensions.result", result);
      return true;
    }

    if (providerBridgeTypes.includes(payload.type) && !payload.type.endsWith(".result")) {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (payload.__originrouterTeamGrant) {
          throw Object.assign(new Error(), { code: "providers_owner_only", statusCode: 403 });
        }
        if (!this.providerRelayService) {
          throw Object.assign(new Error(), { code: "unsupported", statusCode: 404 });
        }
        const { type, ...input } = payload;
        result.data = await this.providerRelayService.handle(
          type.slice("local_control.providers.".length),
          input,
          { remote: true, sourceDeviceId: payload.__originrouterSourceDeviceId },
        );
        result.ok = true;
      } catch (error) {
        result.error = error.code || "provider_operation_failed";
        result.reason = error.message || result.error;
      }
      await reply("local_control.providers.result", result);
      return true;
    }

    if (payload.type === "local_control.injections.get" || payload.type === "local_control.injections.set") {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (!this.injectionService) throw Object.assign(new Error(), { code: "unsupported" });
        result.data = payload.type.endsWith(".get")
          ? await this.injectionService.get() : await this.injectionService.set(payload.config);
        result.ok = true;
      } catch (error) {
        result.error = error.statusCode === 400 ? "invalid_injections" : error.code === "unsupported" ? "unsupported" : "injections_unavailable";
        result.reason = result.error;
      }
      await reply("local_control.injections.result", result);
      return true;
    }

    if (payload.type === "local_control.rewind.settings.get" || payload.type === "local_control.rewind.settings.set") {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (payload.__originrouterTeamGrant) throw Object.assign(new Error(), { code: "owner_only_rewind", statusCode: 403 });
        if (!this.rewindSettingsService) throw Object.assign(new Error(), { code: "unsupported" });
        if (payload.type.endsWith(".get")) {
          result.data = await this.rewindSettingsService.get();
        } else if (payload.sessionId && typeof payload.sessionEnabled === "boolean") {
          this.rewindSettingsService.setSessionOverride(payload.sessionId, payload.sessionEnabled);
          result.data = await this.rewindSettingsService.get();
        } else {
          result.data = await this.rewindSettingsService.set(payload.config);
        }
        result.ok = true;
      } catch (error) {
        result.error = error.code || "rewind_settings_unavailable";
        result.reason = result.error;
      }
      await reply("local_control.rewind.settings.result", result);
      return true;
    }

    if (["agent.rewind.status", "agent.rewind.preview", "agent.rewind.execute", "agent.rewind.redo"].includes(payload.type)) {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, sessionId: String(payload.sessionId || ""), ok: false };
      try {
        if (payload.__originrouterTeamGrant) {
          throw Object.assign(new Error("Only the session owner may rewind"), { code: "owner_only_rewind", statusCode: 403 });
        }
        if (!this.fileHistoryStore) throw Object.assign(new Error(), { code: "unsupported" });
        const stopLiveSession = this.registry?.has?.(payload.sessionId)
          ? () => this.registry.stopSession(payload.sessionId)
          : null;
        const conversationFile = resolveSessionConversationFile({
          externalAgentRegistry: this.registry,
          agentCatalog: this.catalog,
        }, payload.sessionId);
        const engine = sessionEngineFor({
          externalAgentRegistry: this.registry,
          agentCatalog: this.catalog,
        }, payload.sessionId);
        if (payload.type === "agent.rewind.status") {
          result.data = this.fileHistoryStore.getStatus(payload.sessionId);
        } else if (payload.type === "agent.rewind.preview") {
          result.data = this.fileHistoryStore.previewRewind({
            sessionId: payload.sessionId,
            targetTurnId: payload.targetTurnId,
            workspace: payload.workspace || "",
            actor: "owner",
            conversationFile: conversationFile
              || (["claude", "codex"].includes(engine) ? "" : undefined),
          });
        } else if (payload.type === "agent.rewind.execute") {
          if (!["code_and_chat", "code_only", "chat_only"].includes(payload.mode || "code_and_chat")) {
            throw Object.assign(new Error("Invalid rewind mode"), { code: "invalid_rewind_mode", statusCode: 400 });
          }
          // The CLI resolves the native transcript itself. A client-supplied
          // path is never trusted: only the locally resolved, whitelisted
          // file (inside ~/.claude/projects or ~/.codex/sessions) is used.
          result.data = await this.fileHistoryStore.executeRewind({
            sessionId: payload.sessionId,
            targetTurnId: payload.targetTurnId,
            mode: payload.mode || "code_and_chat",
            workspace: payload.workspace || "",
            conflictResolutions: payload.conflictResolutions || {},
            conversationFile: conversationFile || null,
            stopLiveSession,
            actor: "owner",
          });
        } else if (payload.type === "agent.rewind.redo") {
          result.data = await this.fileHistoryStore.executeRedo({
            sessionId: payload.sessionId,
            anchorId: payload.anchorId,
            stopLiveSession,
            actor: "owner",
          });
        }
        result.ok = true;
      } catch (error) {
        result.error = error.code || "rewind_operation_failed";
        result.reason = result.error;
        if (error.statusCode) result.statusCode = error.statusCode;
        if (error.blockers) result.blockers = error.blockers;
        if (error.conflicts) result.conflicts = error.conflicts;
      }
      await reply(`${payload.type}.result`, result);
      return true;
    }

    if (typeof payload.type === "string" && payload.type.startsWith("agent.team.")
        && !payload.type.endsWith(".result")) {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const result = { requestId: payload.requestId, ok: false };
      try {
        if (payload.__originrouterTeamGrant) {
          throw Object.assign(new Error("Only the session owner may manage team settings"), {
            code: "owner_only", statusCode: 403,
          });
        }
        const service = this.teamRuntimeService;
        if (!service) throw Object.assign(new Error(), { code: "unsupported", statusCode: 404 });
        const type = payload.type;
        if (type === "agent.team.fork.export") {
          result.data = await service.exportFork(payload);
        } else if (type === "agent.team.fork.import") {
          result.data = await service.importFork(payload);
        } else if (type === "agent.team.shared_kit.sync") {
          result.data = await service.syncSharedKit(payload);
        } else if (type === "agent.team.grant.issue") {
          result.data = await service.issueGrant(payload);
        } else if (type === "agent.team.grant.revoke") {
          result.data = await service.revokeGrant(payload);
        } else if (type === "agent.team.fingerprint") {
          result.data = service.computeRepoFingerprint(payload.cwd);
        } else if (type === "agent.team.radar.settings.get") {
          result.data = service.getRadarSettings();
        } else if (type === "agent.team.radar.settings.set") {
          result.data = service.setRadarSettings(payload);
        } else if (type === "agent.team.radar.peers") {
          result.data = service.listRadarPeers(payload.repoFingerprint || "");
        } else {
          throw Object.assign(new Error(), { code: "unsupported", statusCode: 404 });
        }
        result.ok = true;
      } catch (error) {
        result.ok = false;
        result.error = error.code || "team_operation_failed";
        result.reason = result.error;
        if (error.statusCode) result.statusCode = error.statusCode;
      }
      await reply(`${payload.type}.result`, result);
      return true;
    }

    if (payload.type === "agent.context.session.request" || payload.type === "agent.context.file.request") {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      const { requestId, sessionId } = payload;
      const result = { requestId, sessionId: typeof sessionId === "string" ? sessionId : "" };
      try {
        result.data = payload.type === "agent.context.session.request"
          ? await buildSessionContextManifest(this.registry, sessionId, { deviceId: this.deviceId, stateDir: this.stateDir })
          : await readContextFile({ path: payload.path, workspacePath: payload.workspacePath,
            catalog: this.catalog, deviceId: this.deviceId, stateDir: this.stateDir });
        result.ok = true;
      } catch (error) {
        result.ok = false;
        result.error = result.reason = sessionContextErrorReason(error);
      }
      await reply(payload.type.replace(/request$/, "result"), result);
      return true;
    }

    if (payload.type === "agent.usage.session.request" || payload.type === "agent.usage.device.request") {
      if (!payload.__originrouterE2eeSessionId || !payload.__originrouterSourceDeviceId ||
          typeof payload.requestId !== "string" || !payload.requestId) return true;
      let result;
      try {
        if (!this.usageIndexer) {
          result = { error: "usage_unsupported", reason: "usage_unsupported" };
        } else {
          const usage = payload.type === "agent.usage.session.request"
            ? await this.usageIndexer.sessionUsage(payload.sessionId, payload.agentType)
            : this.usageIndexer.deviceUsage({ days: payload.days, agent: payload.agent, origin: payload.origin });
          result = usage || { error: "usage_unavailable", reason: "usage_unavailable" };
        }
      } catch {
        result = { error: "usage_error", reason: "usage_error" };
      }
      await reply(payload.type.replace(/request$/, "result"), { ...result, requestId: payload.requestId });
      return true;
    }

    if (payload.type === "agent.subagents.request") {
      const { requestId } = payload;
      if (!requestId) return false;
      let result;
      try { result = await nativeSubagentOperation(this.registry, payload); }
      catch (error) { result = { error: error.message || "Subagent unavailable" }; }
      await this.relayClient.send("agent.subagents.result", { requestId, targetDeviceId: payload.__originrouterSourceDeviceId, ...result },
        { replySessionId: payload.__originrouterE2eeSessionId });
      return true;
    }

    if (payload.type === "agent.control.subscribe" && payload.syncVersion === 1) {
      const { sessionId, requestId } = payload;
      if (typeof sessionId !== "string" || !sessionId || !requestId ||
          !Array.isArray(payload.sessionIds) || payload.sessionIds.length !== 1 ||
          payload.sessionIds[0] !== sessionId) return true;
      if (this.isCollaborationSession?.(sessionId) === true) return true;
      if (!this.registry.has(sessionId)) {
        await reply("agent.interactions.delivery", {
          sessionId, requestId, accepted: false, retryable: true, code: SESSION_NOT_REGISTERED,
        });
        return true;
      }
      const snapshot = this.registry.sessionSync(sessionId, {
        streamId: payload.streamId,
        afterSequence: payload.afterSequence,
      });
      await reply("agent.interactions.snapshot", withoutUndefined({ sessionId, requestId, ...snapshot }));
      return true;
    }

    if (payload.type === "agent.control.subscribe" || payload.type === "agent.interactions.snapshot.request") {
      if (payload.keepalive === true) return true;
      const requested = Array.isArray(payload.sessionIds)
        ? payload.sessionIds
        : [];
      const sessionIds = requested.filter((sessionId) =>
        this.registry.has(sessionId)
        && this.isCollaborationSession?.(sessionId) !== true,
      );
      // One subscribe names every session the App knows about — dozens of
      // them — and each snapshot used to be its own awaited send. Those sends
      // are independent (each names a different session's route), so awaiting
      // them in sequence bought nothing and cost the sum of every round trip:
      // a 40-session subscribe spent seconds here, and because the App paints
      // once per snapshot the user watched the conversation flicker through
      // "syncing" and back for each one. They are not order-coupled, so they
      // go out together.
      //
      // One snapshot is self-contained: a failure to build or send it must
      // not cancel the others, so each is settled rather than awaited.
      await Promise.allSettled(sessionIds.map(async (sessionId) => {
        await reply("agent.interactions.snapshot", {
          sessionId,
          requestId: payload.requestId,
          ...withoutUndefined(this.registry.controlSnapshot(sessionId)),
        });
      }));
      return payload.type === "agent.control.subscribe" || sessionIds.length > 0;
    }

    const sessionId = String(payload.sessionId || "").slice(0, 64);
    if (payload.type === "agent.attachments.list" || payload.type === "agent.attachment.fetch") {
      const { requestId, attachmentId, __originrouterE2eeSessionId, __originrouterSourceDeviceId } = payload;
      if (!__originrouterE2eeSessionId || !__originrouterSourceDeviceId || typeof requestId !== "string" || !sessionId) return true;
      const list = payload.type === "agent.attachments.list";
      const base = { sessionId, requestId, ...(list ? {} : { attachmentId: String(attachmentId || "").slice(0, 96) }) };
      let result;
      try {
        if (!this.attachmentTransfers || this.isCollaborationSession?.(sessionId)) throw new Error("attachment_not_found");
        const conversationId = this.registry.attachmentConversation(sessionId, { scanTranscript: list });
        result = list ? { attachments: this.attachmentTransfers.list(conversationId) }
          : { attachment: await this.attachmentTransfers.fetch(conversationId, attachmentId, sessionId) };
        result = { ...base, ...result, ok: true };
      } catch (error) {
        result = { ...base, ok: false, error: error.code === "SESSION_NOT_FOUND" ? SESSION_NOT_REGISTERED : "attachment_unavailable" };
      }
      await reply(`${payload.type}.result`, result);
      return true;
    }
    if (payload.type === "agent.workspace_file.fetch") {
      const { requestId, path: filePath, metadataOnly, __originrouterE2eeSessionId, __originrouterSourceDeviceId } = payload;
      if (!__originrouterE2eeSessionId || !__originrouterSourceDeviceId || typeof requestId !== "string" || !requestId.trim() || !sessionId) return true;
      const safePath = typeof filePath === "string" ? filePath.slice(0, 4096) : "";
      const base = { sessionId, requestId, path: safePath };
      let result;
      try {
        if (!this.attachmentTransfers || !safePath.trim() || this.isCollaborationSession?.(sessionId)) {
          throw Object.assign(new Error("workspace_file_unavailable"), { code: "workspace_file_unavailable" });
        }
        const { conversationId, cwd, trustedArtifactDirs } = this.registry.workspaceFileContext(sessionId);
        if (metadataOnly === true && typeof this.attachmentTransfers.store?.statWorkspaceFile === "function") {
          const meta = this.attachmentTransfers.store.statWorkspaceFile({ filePath: safePath, cwd, trustedArtifactDirs });
          result = { ...base, metadataOnly: true, ...meta, ok: true };
        } else {
          const fetched = await this.attachmentTransfers.fetchWorkspaceFile(
            conversationId, cwd, safePath, sessionId, { trustedArtifactDirs },
          );
          result = { ...base, ...fetched, ok: true };
        }
      } catch (error) {
        const code = error.code === "SESSION_NOT_FOUND"
          ? SESSION_NOT_REGISTERED
          : error.code === "agent_conversation_deleted"
          ? "agent_conversation_deleted"
          : error.code === "collaboration_session_only"
          ? "collaboration_session_only"
          : "workspace_file_unavailable";
        result = { ...base, ok: false, error: code };
      }
      await reply("agent.workspace_file.fetch.result", result);
      return true;
    }
    const replyControlDelivery = (result) => {
      const refusal = { sessionId, accepted: false, ...result };
      if (payload.type === "agent.message" && payload.messageId) {
        return reply("agent.message.result", {
          ...refusal, messageId: payload.messageId, eventId: `message-refusal:${payload.messageId}`,
        });
      }
      if (payload.type === "agent.interaction.resolve" && payload.interactionId && payload.responseId) {
        return reply("agent.interaction.result", {
          ...refusal,
          interactionId: payload.interactionId,
          responseId: payload.responseId,
          eventId: `approval-refusal:${payload.responseId}`,
          status: "failed",
          deliveryRejected: true,
        });
      }
      return reply("agent.control.delivery", withoutUndefined({ ...refusal, requestId: payload.requestId }));
    };
    if (sessionId && payload.type === "agent.history.request"
        && !this.registry.has(sessionId)) {
      // Nothing else in the dispatch chain reads a transcript, so a request
      // for a session this daemon has not registered used to fall through
      // unanswered and the App waited out its whole history deadline. The
      // usual cause is a wrapper that announced the session to the account a
      // moment before it registered here — so the answer is "not yet", and
      // the App asks again rather than showing a failure.
      await reply("agent.history.delivery", {
        sessionId,
        requestId: payload.requestId,
        accepted: false,
        retryable: true,
        code: SESSION_NOT_REGISTERED,
        reason: "The session is not registered on this device yet.",
      });
      return true;
    }
    const expectsControlReply = payload.type === "agent.command"
      || (payload.type === "agent.message" && payload.messageId)
      || (payload.type === "agent.interaction.resolve" && payload.interactionId && payload.responseId);
    if (sessionId && expectsControlReply && !this.registry.has(sessionId)) {
      await replyControlDelivery({
        retryable: true,
        code: SESSION_NOT_REGISTERED,
        reason: "The session is not registered on this device yet.",
      });
      return true;
    }
    if (!sessionId || !this.registry.has(sessionId)) return false;
    // Ordinary Agent controls are intentionally unavailable for collaboration
    // workers. The collaboration runtime owns their command path and projects
    // results through the collaboration conversation.
    if (this.isCollaborationSession?.(sessionId) === true) return false;

    if (payload.type === "agent.history.request") {
      let history;
      try {
        history = this.registry.history(sessionId, {
          beforeCursor: payload.beforeCursor,
          limit: payload.limit,
          historyVersion: payload.historyVersion,
          ensureDialogue: payload.ensureDialogue === true,
          body: payload.body,
          outline: payload.outline,
          aroundMessageId: payload.aroundMessageId,
          aroundIndex: payload.aroundIndex,
          afterCursor: payload.afterCursor,
        });
      } catch (error) {
        await reply("agent.history.delivery", {
          sessionId,
          requestId: payload.requestId,
          accepted: false,
          retryable: false,
          code: error?.code === "TRANSCRIPT_TOO_LARGE" ? "transcript_too_large" : "transcript_read_failed",
          reason: "The device could not read this conversation's history.",
        });
        return true;
      }
      if (history.transcriptPending === true) {
        // Same shape as the not-registered answer above: the transcript is
        // not written yet, not absent. The App's retry ladder re-asks, and
        // the page it eventually gets carries the turn it came too early
        // for — where an empty success would have been read as final.
        await reply("agent.history.delivery", {
          sessionId,
          requestId: payload.requestId,
          accepted: false,
          retryable: true,
          code: TRANSCRIPT_PENDING,
          ...(history.pendingReason ? { pendingReason: history.pendingReason } : {}),
          reason: "The session transcript is not written yet.",
        });
        return true;
      }
      await reply("agent.history.page", {
        sessionId,
        requestId: payload.requestId,
        ...withoutUndefined(history),
      });
      return true;
    }

    if (!SESSION_COMMAND_TYPES.has(payload.type)) return false;
    // Commands are for a live process, not for the run the registry still
    // knows. A retained detached row answers reads — its transcript is a
    // durable fact — but a command queued onto it has no poller to drain it,
    // so the App hears the refusal instead of writing into a queue nobody
    // reads.
    //
    // The gate is both halves together. A detached run that is no longer
    // live is refused outright. A live session holding a pending approval
    // reads `waiting_approval` while its process is very much alive — the
    // public status is not the presence fact — and a run in its re-attach
    // window (`attached === false`, still `running`) queues so a message
    // sent mid-restart is not dropped.
    const facts = this.registry.sessionFacts?.(sessionId);
    if (facts && facts.attached === false && facts.status !== "running") {
      await replyControlDelivery({
        retryable: false,
        code: SESSION_DETACHED,
        reason: "The session is not running on this device.",
      });
      return true;
    }
    if (payload.type === "agent.message" && payload.content?.length
        && !agyPromptContent(payload.message, payload.content, { image: true, embeddedContext: true })) {
      await replyControlDelivery({ retryable: false, code: "invalid_attachments" });
      return true;
    }
    if (payload.type === "agent.message" && payload.attachments != null) {
      try {
        if (!payload.__originrouterE2eeSessionId || !this.attachmentTransfers) throw new Error("encrypted_attachment_route_required");
        const { conversationId } = this.registry.require(sessionId);
        const staged = await materializeIncomingAttachments({
          conversationKey: conversationId,
          attachments: payload.attachments,
          store: this.attachmentTransfers.store,
          serverClient: this.attachmentTransfers.serverClient,
          messageId: payload.messageId,
        });
        payload = { ...payload, attachments: staged.map(item => attachmentRefForClient(item, { local: true })) };
      } catch {
        await replyControlDelivery({ retryable: true, code: "attachment_unavailable" });
        return true;
      }
    }
    try {
      this.registry.enqueueCommand(sessionId, payload);
    } catch (error) {
      if (error?.code !== "SESSION_NOT_ACTIVE") throw error;
      // The row went stale between the check and the write. The App still
      // gets a terminal answer rather than the silent drop an uncaught
      // throw would have produced.
      await replyControlDelivery({
        retryable: false,
        code: SESSION_DETACHED,
        reason: "The session is not running on this device.",
      });
    }
    return true;
  }

  /**
   * Publish the CLI's attachment facts for a session to the cloud.
   *
   * Attachment (is the Agent process here?) is a different axis from the turn
   * status (is it working?). The cloud mirrors both; it must not synthesise
   * either from the other. This is what keeps a session that stopped locally
   * from being resurrected by a later heartbeat.
   */
  async forwardAttachment(
    notification,
    {
      attached,
      detachedAt = null,
      status = null,
      exitStatus = null,
      currentStep = null,
    } = {},
  ) {
    const sessionId = String(notification?.sessionId || "").slice(0, 64);
    if (!sessionId) return false;
    if (this.isCollaborationSession?.(sessionId) === true) return false;
    const session = this.registry?.attachmentOf?.(sessionId)
      || notification?.payload?.session
      || (attached === false ? { detachedAt: detachedAt || null } : null);
    if (!session) return false;
    const isAttached = attached === true;
    const activeStatuses = new Set([
      "starting",
      "running",
      "waiting_approval",
      "waiting_input",
      "waiting_device",
    ]);
    const terminalStatuses = new Set(["completed", "stopped", "failed"]);
    const normalizedStatus = String(status || session.status || "").trim().toLowerCase();
    const normalizedExitStatus = String(exitStatus || "").trim().toLowerCase();
    const normalizedStep = String(
      currentStep || session.current_step || session.currentStep || "",
    ).trim().slice(0, 255);
    const payload = withoutUndefined({
      sessionId,
      attached: isAttached,
      attachedAt: session.attached_at || session.attachedAt || null,
      detachedAt: detachedAt || session.detached_at || session.detachedAt || null,
      lastActivityAt:
        session.last_activity_at || session.lastActivityAt || null,
      ...(isAttached && activeStatuses.has(normalizedStatus)
        ? {
            status: normalizedStatus,
            ...(normalizedStep ? { currentStep: normalizedStep } : {}),
          }
        : {}),
      ...(!isAttached && terminalStatuses.has(normalizedExitStatus)
        ? { exitStatus: normalizedExitStatus }
        : {}),
    });
    const targetDeviceId = String(
      this.targetDeviceForSession?.(sessionId) || "",
    ).slice(0, 191);
    await this.relayClient.send("agent.session.presence", {
      ...payload,
      ...(targetDeviceId ? { targetDeviceId } : {}),
    });
    return true;
  }

  async forwardRegistryNotification(notification) {
    const notificationType = notification?.type;
    if (notificationType === "registered") {
      return this.forwardAttachment(notification, {
        attached: true,
        status: notification?.payload?.status || null,
      });
    }
    if (notificationType === "unregistered") {
      const detachedAt = notification?.payload?.detachedAt
        || notification?.payload?.session?.detached_at
        || null;
      const exitStatus = notification?.payload?.status
        || notification?.payload?.session?.status
        || null;
      return this.forwardAttachment(notification, {
        attached: false,
        detachedAt,
        exitStatus,
      });
    }
    if (notificationType === "updated") {
      // An `updated` notification carrying an explicit attach/detach flag is a
      // lifecycle transition (e.g. stale expiry or re-attach). Plain updates
      // are turn telemetry and stay out of the presence channel unless they
      // carry one.
      if (notification?.payload?.attached === true) {
        return this.forwardAttachment(notification, {
          attached: true,
          status: notification?.payload?.status || null,
        });
      }
      if (notification?.payload?.attached === false) {
        const detachedAt = notification?.payload?.detachedAt || null;
        return this.forwardAttachment(notification, { attached: false, detachedAt });
      }
      return false;
    }
    if (notificationType !== "event") return false;
    const event = notification.payload;
    const sessionId = String(
      notification.sessionId || event?.sessionId || "",
    ).slice(0, 64);
    if (!sessionId || !event || typeof event !== "object") return false;
    // Do not duplicate collaboration worker events into the ordinary Agent
    // stream. CollaborationRuntime delivers them to the matching run/page.
    if (this.isCollaborationSession?.(sessionId) === true) return false;
    const targetDeviceId = String(
      this.targetDeviceForSession?.(sessionId) || "",
    ).slice(0, 191);
    const route = targetDeviceId ? { targetDeviceId } : {};

    // Ordinary Agent sessions are broadcast to every subscribed App. A
    // targeted visible session is delivered to its target and other active
    // subscribers by the E2EE transport.
    const send = targetDeviceId && typeof this.relayClient.sendTargetedAndSubscribers === "function"
      ? (type, payload) => this.relayClient.sendTargetedAndSubscribers(
        type,
        payload,
        { targetDeviceId, routeKey: sessionId },
      )
      : targetDeviceId
      ? (type, payload) => this.relayClient.send(type, payload)
      : typeof this.relayClient.sendBroadcast === "function"
      ? (type, payload) => this.relayClient.sendBroadcast(type, payload, { routeKey: sessionId })
      : (type, payload) => this.relayClient.send(type, payload);
    const noteUndelivered = (type, result) => {
      // A stream event the relay could not place is permanent loss for every
      // viewer that was meant to see it — there is no replay of the live
      // tail. The loss itself used to be invisible: `no_subscribers` is a
      // value, not an error, so nothing anywhere said the event went
      // nowhere. The snapshot resync is the repair; this line is the
      // evidence of why it was needed.
      if (!result || result.accepted !== false) return;
      console.warn(
        `[external-agent-relay] event undelivered: type=${type} session=${sessionId} reason=${result.reason || "unknown"}`,
      );
    };
    if (DIRECT_APP_EVENT_TYPES.has(event.type)) {
      noteUndelivered(
        event.type,
        await send(
          event.type,
          withoutUndefined({ ...event, sessionId, ...route }),
        ),
      );
      return true;
    }
    const { sessionId: _eventSessionId, ...eventWithoutSessionId } = event;
    noteUndelivered(
      "agent.stream.event",
      await send("agent.stream.event", {
        sessionId,
        ...route,
        ...(event.syncStreamId ? { syncStreamId: event.syncStreamId } : {}),
        event: withoutUndefined(eventWithoutSessionId),
      }),
    );
    return true;
  }
}
