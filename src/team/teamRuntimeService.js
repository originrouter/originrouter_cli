import { createHash, createPrivateKey, randomUUID, sign as cryptoSign } from "node:crypto";

import { computeRepoFingerprint } from "./repoFingerprint.js";
import { exportSessionFork, importSessionFork } from "./sessionFork.js";
import { installSharedKitItem } from "./sharedKit.js";
import { signSessionGrant } from "./ephemeralGrantBroker.js";
import { readDeviceE2eeIdentity } from "../crypto/deviceE2eeIdentity.js";
import { resolveSessionConversationFile } from "../rewind/conversationFileResolver.js";

const MANIFEST_META_KEYS = [
  "engine",
  "repo_fingerprint",
  "source_branch",
  "title",
  "turn_count",
  "estimated_context_tokens",
  "fork_mode",
  "has_dirty_patch",
  "attachments_mode",
  "redacted_secret_count",
  "sender_device_id",
  "sender_key_id",
  "bundle_signature",
  "bundle_nonce",
  "wrapped_keys",
];

function httpError(message, { code = "team_runtime_error", statusCode = 400 } = {}) {
  return Object.assign(new Error(message), { code, statusCode });
}

function pickManifestMeta(meta = {}) {
  const out = {};
  for (const key of MANIFEST_META_KEYS) {
    if (meta[key] !== undefined) out[key] = meta[key];
  }
  return out;
}

function signSessionGrantForServer(grantFields, ownerSignPrivateKey) {
  // The server verifies the grant signature over the canonical grant body
  // WITHOUT `expires_at` (the server stamps `expires_at = now + ttl_seconds`
  // itself). The local `signSessionGrant` includes `expires_at` because the
  // CLI broker re-verifies the full record locally.
  const canonical = {
    grant_id: String(grantFields.grant_id),
    group_id: Number(grantFields.group_id),
    session_id: String(grantFields.session_id),
    owner_user_id: Number(grantFields.owner_user_id),
    owner_device_id: String(grantFields.owner_device_id),
    owner_key_id: String(grantFields.owner_key_id),
    owner_epoch: Number(grantFields.owner_epoch),
    grantee_user_id: Number(grantFields.grantee_user_id),
    grantee_device_id: String(grantFields.grantee_device_id),
    grantee_key_id: String(grantFields.grantee_key_id),
    grantee_epoch: Number(grantFields.grantee_epoch),
    role: String(grantFields.role),
  };
  const sorted = {};
  for (const key of Object.keys(canonical).sort()) sorted[key] = canonical[key];
  const bytes = Buffer.from(
    "originrouter/team-session-grant/v1\n" + JSON.stringify(sorted),
    "utf8",
  );
  return cryptoSign(null, bytes, ownerSignPrivateKey).toString("base64url");
}

export class TeamRuntimeService {
  constructor({
    stateDir,
    deviceId,
    apiClient,
    fetchFn = globalThis.fetch,
    externalAgentRegistry = null,
    agentCatalog = null,
    grantBroker = null,
    radarCoordinator = null,
    rewindStore = null,
    rotateGroupKey = null,
  } = {}) {
    this.stateDir = stateDir;
    this.deviceId = typeof deviceId === "function" ? deviceId : () => deviceId || "";
    this.apiClient = apiClient;
    this.fetchFn = fetchFn;
    this.externalAgentRegistry = externalAgentRegistry;
    this.agentCatalog = agentCatalog;
    this.grantBroker = grantBroker;
    this.radarCoordinator = radarCoordinator;
    this.rewindStore = rewindStore;
    this.rotateGroupKey = rotateGroupKey;
  }

  _requireApi() {
    if (!this.apiClient) {
      throw httpError("Team runtime is unavailable without account credentials.", {
        code: "team_auth_unavailable",
        statusCode: 503,
      });
    }
  }

  _identity() {
    const identity = readDeviceE2eeIdentity(this.stateDir);
    if (!identity?.public_identity || !identity?.signing_private_jwk || !identity?.agreement_private_jwk) {
      throw httpError("Device E2EE identity is not available.", {
        code: "device_e2ee_identity_unavailable",
        statusCode: 503,
      });
    }
    return identity;
  }

  async _peerKeys(groupId) {
    this._requireApi();
    const data = await this.apiClient(`/cli/v1/groups/${groupId}/peer-keys`, { method: "GET" });
    return Array.isArray(data?.peers) ? data.peers : [];
  }

  _localPeer(peers, identity) {
    const deviceId = this.deviceId();
    return peers.find((peer) =>
      String(peer.device_id || "") === deviceId
      && String(peer.key_id || "") === String(identity.public_identity.key_id || ""),
    ) || peers.find((peer) => String(peer.device_id || "") === deviceId) || null;
  }

  _sessionInfo(sessionId) {
    const id = String(sessionId || "").trim();
    if (!id) throw httpError("sessionId is required", { code: "invalid_session_id", statusCode: 400 });
    let engine = "";
    let workspace = "";
    let title = "";
    try {
      const facts = this.externalAgentRegistry?.sessionFacts?.(id);
      const live = this.externalAgentRegistry?.require?.(id);
      const projected = live ? this.externalAgentRegistry.project?.(live) : null;
      engine = String(facts?.agent || projected?.agent_type || "");
      workspace = String(live?.cwd || projected?.workspace_path || "");
      title = String(projected?.title || live?.title || "");
    } catch {}
    try {
      const conversation = this.agentCatalog?.getConversation?.(id);
      if (conversation) {
        engine = engine || String(conversation.agent_type || "");
        workspace = workspace || String(conversation.workspace_path || "");
        title = title || String(conversation.title || "");
      }
    } catch {}
    const transcriptPath = resolveSessionConversationFile(this, id);
    return { sessionId: id, engine, workspace, title, transcriptPath };
  }

  async exportFork({
    groupId,
    sessionId,
    forkMode = "full",
    maxTurn = null,
    attachmentsMode = "strip",
    includeDirtyPatch = false,
  } = {}) {
    this._requireApi();
    if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) {
      throw httpError("groupId is required", { code: "invalid_group_id", statusCode: 400 });
    }
    if (!["full", "latest_compact", "turn_slice"].includes(forkMode)) {
      throw httpError(`Unsupported forkMode: ${forkMode}`, { code: "invalid_fork_mode", statusCode: 400 });
    }
    if (forkMode === "turn_slice" && (!Number.isInteger(Number(maxTurn)) || Number(maxTurn) <= 0)) {
      throw httpError("maxTurn is required for turn_slice", { code: "invalid_max_turn", statusCode: 400 });
    }
    if (!["strip", "bundle"].includes(attachmentsMode)) {
      throw httpError(`Unsupported attachmentsMode: ${attachmentsMode}`, { code: "invalid_attachments_mode", statusCode: 400 });
    }
    const info = this._sessionInfo(sessionId);
    if (!["claude", "codex"].includes(info.engine)) {
      throw httpError(`Session Fork is not supported for engine "${info.engine || "unknown"}"`, {
        code: "unsupported_engine_binary_db",
        statusCode: 400,
      });
    }
    if (!info.transcriptPath) {
      throw httpError("Session transcript file was not found on this device.", {
        code: "session_file_not_found",
        statusCode: 404,
      });
    }
    const workspaceDir = info.workspace;
    if (!workspaceDir) {
      throw httpError("Session workspace is unknown on this device.", {
        code: "session_workspace_unavailable",
        statusCode: 409,
      });
    }
    const identity = this._identity();
    const peers = await this._peerKeys(groupId);
    const localDeviceId = this.deviceId();
    const recipientDevices = peers
      .filter((peer) => String(peer.device_id || "") !== localDeviceId)
      .filter((peer) => peer.dh_public_key)
      .map((peer) => ({
        userId: peer.user_id,
        deviceId: peer.device_id,
        keyId: peer.key_id,
        dhPublicKey: peer.dh_public_key,
      }));
    if (recipientDevices.length === 0) {
      throw httpError("The group has no peer devices to seal the fork for.", {
        code: "recipient_devices_required",
        statusCode: 409,
      });
    }
    const exported = exportSessionFork({
      engine: info.engine,
      sessionFilePath: info.transcriptPath,
      workspaceDir,
      title: info.title || "",
      forkMode,
      maxTurn: forkMode === "turn_slice" ? Number(maxTurn) : null,
      attachmentsMode,
      includeDirtyPatch: Boolean(includeDirtyPatch),
      recipientDevices,
      senderDeviceId: identity.public_identity.device_id,
      senderKeyId: identity.public_identity.key_id,
      senderSignPrivateKey: createPrivateKey({ key: identity.signing_private_jwk, format: "jwk" }),
    });
    const grant = await this.apiClient(`/cli/v1/groups/${groupId}/forks/upload-grant`, {
      method: "POST",
      body: {
        name: `${(info.title || info.sessionId).slice(0, 120)}.jsonl.enc`,
        size_bytes: exported.sizeBytes,
        sha256: exported.sha256,
        source_device_id: identity.public_identity.device_id,
        meta: pickManifestMeta(exported.meta),
      },
    });
    const form = new FormData();
    for (const [key, value] of Object.entries(grant?.fields || {})) {
      form.append(key, String(value));
    }
    form.append("file", new Blob([exported.encryptedBundle], { type: "application/octet-stream" }), "fork.bin");
    const upload = await this.fetchFn(grant.upload_url, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!upload.ok) {
      throw httpError(`Fork upload failed (HTTP ${upload.status})`, {
        code: "team_fork_oss_upload_failed",
        statusCode: 502,
      });
    }
    const completed = await this.apiClient(
      `/cli/v1/groups/${groupId}/forks/${encodeURIComponent(grant.file_id)}/complete`,
      { method: "POST", body: { sha256: exported.sha256 } },
    );
    const fork = completed && typeof completed === "object"
      ? completed
      : {
          file_id: grant.file_id,
          group_id: Number(groupId),
          name: grant?.name || "",
          size_bytes: exported.sizeBytes,
          sha256: exported.sha256,
          meta: exported.meta,
        };
    return {
      fork: {
        ...fork,
        fileId: fork.file_id || grant.file_id,
        sizeBytes: fork.size_bytes ?? exported.sizeBytes,
        redactedSecretCount:
          fork.meta?.redacted_secret_count ?? exported.meta.redacted_secret_count ?? 0,
      },
      highContextWarning: exported.highContextWarning,
      redactedSecretCount: exported.meta.redacted_secret_count,
      sizeBytes: exported.sizeBytes,
    };
  }

  async importFork({
    groupId,
    fileId,
    targetWorkspace,
    createWorktree = true,
  } = {}) {
    this._requireApi();
    if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) {
      throw httpError("groupId is required", { code: "invalid_group_id", statusCode: 400 });
    }
    if (!String(fileId || "").trim()) {
      throw httpError("fileId is required", { code: "invalid_file_id", statusCode: 400 });
    }
    if (!String(targetWorkspace || "").trim()) {
      throw httpError("targetWorkspace is required", { code: "invalid_workspace", statusCode: 400 });
    }
    const identity = this._identity();
    const peers = await this._peerKeys(groupId);
    const localPeer = this._localPeer(peers, identity);
    if (!localPeer) {
      throw httpError("This device is not a trusted member device of the group.", {
        code: "local_device_not_in_group",
        statusCode: 403,
      });
    }
    const grant = await this.apiClient(
      `/cli/v1/groups/${groupId}/forks/${encodeURIComponent(fileId)}/download-grant`,
      { method: "POST" },
    );
    const response = await this.fetchFn(grant.download_url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw httpError(`Fork download failed (HTTP ${response.status})`, {
        code: "team_fork_oss_download_failed",
        statusCode: 502,
      });
    }
    const encryptedBundle = Buffer.from(await response.arrayBuffer());
    const actualSha = createHash("sha256").update(encryptedBundle).digest("hex");
    const expectedSha = String(grant.sha256 || "").toLowerCase();
    if (expectedSha && actualSha !== expectedSha) {
      throw httpError("Downloaded fork bundle checksum does not match.", {
        code: "team_fork_sha256_mismatch",
        statusCode: 409,
      });
    }
    const meta = grant.meta || {};
    const senderPeer = peers.find((peer) =>
      String(peer.device_id || "") === String(meta.sender_device_id || "")
      && (!meta.sender_key_id || String(peer.key_id || "") === String(meta.sender_key_id || "")),
    );
    const senderSignPublicKey = String(
      senderPeer?.sign_public_key || meta.sender_sign_public_key || "",
    );
    const imported = importSessionFork({
      encryptedBundle,
      meta,
      localUserId: localPeer.user_id,
      localDeviceId: localPeer.device_id,
      localKeyId: localPeer.key_id,
      localX25519PrivateKey: createPrivateKey({ key: identity.agreement_private_jwk, format: "jwk" }),
      senderSignPublicKey,
      targetWorkspaceDir: targetWorkspace,
      applyDirtyPatchInWorktree: Boolean(createWorktree),
    });
    return {
      sessionId: imported.sessionId,
      engine: imported.engine,
      workspace: imported.workspaceDir,
      worktreePath: imported.worktreePath || null,
      repoMismatch: imported.repoMismatch,
      importedRecordCount: imported.importedRecordCount,
    };
  }

  async syncSharedKit({
    groupId,
    itemId,
    targetWorkspace,
    envValues = {},
    reviewConfirmed = false,
  } = {}) {
    this._requireApi();
    if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) {
      throw httpError("groupId is required", { code: "invalid_group_id", statusCode: 400 });
    }
    if (!String(itemId || "").trim()) {
      throw httpError("itemId is required", { code: "invalid_item_id", statusCode: 400 });
    }
    if (!String(targetWorkspace || "").trim()) {
      throw httpError("targetWorkspace is required", { code: "invalid_workspace", statusCode: 400 });
    }
    const data = await this.apiClient(`/cli/v1/groups/${groupId}/shared-kit`, { method: "GET" });
    const items = Array.isArray(data?.items) ? data.items : [];
    const item = items.find((entry) => String(entry.id || "") === String(itemId));
    if (!item) {
      throw httpError("Shared kit item was not found.", { code: "shared_kit_item_not_found", statusCode: 404 });
    }
    if (item.kind === "hook" && reviewConfirmed !== true) {
      throw httpError("Hook requires explicit plaintext review approval.", {
        code: "hook_review_required",
        statusCode: 409,
      });
    }
    const installed = installSharedKitItem({
      groupId: Number(groupId),
      item,
      workspaceDir: targetWorkspace,
      localEnvValues: envValues && typeof envValues === "object" ? envValues : {},
      explicitHookApproved: reviewConfirmed === true,
    });
    return { appliedPath: installed.installedPath, version: Number(item.version || 1) };
  }

  async issueGrant({
    groupId,
    sessionId,
    sessionTitle = "",
    granteeUserId,
    granteeDeviceId,
    granteeKeyId,
    granteeEpoch,
    role = "viewer",
    ttlSeconds = 3600,
  } = {}) {
    this._requireApi();
    if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) {
      throw httpError("groupId is required", { code: "invalid_group_id", statusCode: 400 });
    }
    if (!String(sessionId || "").trim()) {
      throw httpError("sessionId is required", { code: "invalid_session_id", statusCode: 400 });
    }
    if (!["viewer", "copilot"].includes(role)) {
      throw httpError("role must be viewer or copilot", { code: "invalid_grant_role", statusCode: 400 });
    }
    const ttl = Number(ttlSeconds);
    if (!Number.isFinite(ttl) || ttl < 60 || ttl > 86400) {
      throw httpError("ttlSeconds must be between 60 and 86400", { code: "invalid_grant_ttl", statusCode: 400 });
    }
    const identity = this._identity();
    const peers = await this._peerKeys(groupId);
    const ownerPeer = this._localPeer(peers, identity);
    if (!ownerPeer) {
      throw httpError("This device is not a trusted owner device of the group.", {
        code: "owner_device_not_trusted",
        statusCode: 403,
      });
    }
    const granteePeer = peers.find((peer) =>
      String(peer.device_id || "") === String(granteeDeviceId || "")
      && String(peer.key_id || "") === String(granteeKeyId || ""),
    );
    if (!granteePeer) {
      throw httpError("The grantee device is not a trusted group device.", {
        code: "grantee_device_not_trusted",
        statusCode: 403,
      });
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const grantId = `grant_${randomUUID().replaceAll("-", "")}`;
    const grantFields = {
      grant_id: grantId,
      group_id: Number(groupId),
      session_id: String(sessionId),
      owner_user_id: Number(ownerPeer.user_id),
      owner_device_id: String(ownerPeer.device_id),
      owner_key_id: String(ownerPeer.key_id),
      owner_epoch: Number(ownerPeer.epoch || identity.public_identity.epoch || 1),
      grantee_user_id: Number(granteePeer.user_id),
      grantee_device_id: String(granteePeer.device_id),
      grantee_key_id: String(granteePeer.key_id),
      grantee_epoch: Number(granteeEpoch || granteePeer.epoch || 1),
      role,
      expires_at: nowSeconds + ttl,
    };
    const signingKey = createPrivateKey({ key: identity.signing_private_jwk, format: "jwk" });
    const localSigned = signSessionGrant(grantFields, signingKey);
    const serverSignature = signSessionGrantForServer(grantFields, signingKey);
    const created = await this.apiClient(`/cli/v1/groups/${groupId}/grants`, {
      method: "POST",
      body: {
        grant_id: grantFields.grant_id,
        session_id: grantFields.session_id,
        owner_device_id: grantFields.owner_device_id,
        owner_key_id: grantFields.owner_key_id,
        owner_epoch: grantFields.owner_epoch,
        grantee_user_id: grantFields.grantee_user_id,
        grantee_device_id: grantFields.grantee_device_id,
        grantee_key_id: grantFields.grantee_key_id,
        grantee_epoch: grantFields.grantee_epoch,
        role: grantFields.role,
        ttl_seconds: ttl,
        signature: serverSignature,
        session_title: String(sessionTitle || "").slice(0, 191),
      },
    });
    try {
      this.grantBroker?.registerActiveGrant?.(localSigned, identity.public_identity.signing_public_key);
    } catch {}
    return { grant: created || { ...grantFields, signature: serverSignature, session_title: sessionTitle } };
  }

  async revokeGrant({ groupId, grantId, sessionId = "" } = {}) {
    this._requireApi();
    if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) {
      throw httpError("groupId is required", { code: "invalid_group_id", statusCode: 400 });
    }
    if (!String(grantId || "").trim()) {
      throw httpError("grantId is required", { code: "invalid_grant_id", statusCode: 400 });
    }
    let serverError = null;
    try {
      await this.apiClient(
        `/cli/v1/groups/${groupId}/grants/${encodeURIComponent(grantId)}`,
        { method: "DELETE" },
      );
    } catch (error) {
      serverError = error;
    }
    let revoked = { revoked: false, rotated: false };
    try {
      revoked = this.grantBroker?.revokeGrant?.(grantId, { reason: "revoked" }) || revoked;
    } catch {}
    if (serverError && !revoked.revoked) throw serverError;
    if (!revoked.revoked && sessionId && typeof this.rotateGroupKey === "function") {
      // The grant lived only on the server (this daemon never held it), but a
      // revoked grant still needs forward secrecy on the session's group key.
      try {
        this.rotateGroupKey(sessionId);
        revoked = { revoked: true, rotated: true };
      } catch {}
    }
    return { revoked: true, rotated: Boolean(revoked.rotated), grantId, sessionId: sessionId || revoked.sessionId || "" };
  }

  computeRepoFingerprint(cwd) {
    return computeRepoFingerprint(String(cwd || ""));
  }

  getRadarSettings() {
    const coord = this.radarCoordinator;
    if (!coord) return { mode: "warn", stealth: false };
    return { mode: coord.mode, stealth: Boolean(coord.stealth) };
  }

  setRadarSettings({ mode, stealth } = {}) {
    const coord = this.radarCoordinator;
    if (!coord) throw httpError("Radar coordinator unavailable", { code: "radar_unavailable", statusCode: 503 });
    if (typeof mode === "string") coord.setMode(mode);
    if (typeof stealth === "boolean") coord.setStealth(stealth);
    return { mode: coord.mode, stealth: Boolean(coord.stealth) };
  }

  listRadarPeers(repoFingerprint = "") {
    const coord = this.radarCoordinator;
    if (!coord) return { peers: [] };
    return { peers: coord.listActivePeers(String(repoFingerprint || "")) };
  }
}
