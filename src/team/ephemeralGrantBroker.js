import crypto from 'node:crypto';

const GRANT_SIGN_DOMAIN = Buffer.from('originrouter/team-session-grant/v1\n', 'utf8');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Strict per-role allowlists matching originrouter_server/app/services/relay_manager.py
const VIEWER_ALLOWED_TYPES = new Set([
  'agent.control.subscribe',
  'agent.interactions.snapshot.request',
  'agent.history.request',
  'e2ee.sessions.reset',
]);

const COPILOT_ALLOWED_TYPES = new Set([
  ...VIEWER_ALLOWED_TYPES,
  'agent.message',
  'agent.command',
]);

function canonicalJson(obj) {
  const keys = Object.keys(obj).sort();
  const ordered = {};
  for (const k of keys) ordered[k] = obj[k];
  return JSON.stringify(ordered);
}

function ed25519PublicKeyFromB64Url(rawB64) {
  if (typeof rawB64 === 'object' && rawB64?.type === 'public') return rawB64;
  const raw = Buffer.from(String(rawB64 || ''), 'base64url');
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Compute an 80-bit Crockford Base32 TOFU Safety Code derived from `keyId`,
 * byte-for-byte identical to Flutter's `deviceE2eeSafetyCode(keyId)`.
 */
export function computeSafetyNumber(keyIdOrOpts) {
  const rawKeyId =
    typeof keyIdOrOpts === 'string'
      ? keyIdOrOpts
      : String(
          keyIdOrOpts?.keyId ||
            `${keyIdOrOpts?.deviceId || ''}:${keyIdOrOpts?.signPublicKey || ''}:${keyIdOrOpts?.dhPublicKey || ''}`
        );
  const normalized = rawKeyId.trim();
  const encoded = normalized.startsWith('sha256:') ? normalized.slice(7) : normalized;
  let digest;
  try {
    const decoded = Buffer.from(encoded, 'base64url');
    digest =
      decoded.length === 32
        ? decoded
        : crypto.createHash('sha256').update(normalized, 'utf8').digest();
  } catch {
    digest = crypto.createHash('sha256').update(normalized, 'utf8').digest();
  }

  let buffer = 0;
  let bitCount = 0;
  let output = '';
  for (let i = 0; i < 10; i += 1) {
    buffer = (buffer << 8) | digest[i];
    bitCount += 8;
    while (bitCount >= 5) {
      bitCount -= 5;
      output += CROCKFORD_BASE32[(buffer >> bitCount) & 31];
      buffer &= bitCount === 0 ? 0 : (1 << bitCount) - 1;
    }
  }
  const groups = [];
  for (let i = 0; i < output.length; i += 4) {
    groups.push(output.slice(i, i + 4));
  }
  return groups.join(' ');
}

export function signSessionGrant(grantFields, ownerSignPrivateKey) {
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
    expires_at: Number(grantFields.expires_at),
  };
  const sig = crypto.sign(
    null,
    Buffer.concat([GRANT_SIGN_DOMAIN, Buffer.from(canonicalJson(canonical), 'utf8')]),
    ownerSignPrivateKey
  );
  return { ...canonical, signature: sig.toString('base64url') };
}

export function verifySessionGrant(signedGrant, ownerSignPublicKey, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!signedGrant || typeof signedGrant !== 'object') {
    return { valid: false, reason: 'invalid_grant_object' };
  }
  if (Number(signedGrant.expires_at) <= nowSeconds) {
    return { valid: false, reason: 'grant_expired' };
  }
  const canonical = {
    grant_id: String(signedGrant.grant_id),
    group_id: Number(signedGrant.group_id),
    session_id: String(signedGrant.session_id),
    owner_user_id: Number(signedGrant.owner_user_id),
    owner_device_id: String(signedGrant.owner_device_id),
    owner_key_id: String(signedGrant.owner_key_id),
    owner_epoch: Number(signedGrant.owner_epoch),
    grantee_user_id: Number(signedGrant.grantee_user_id),
    grantee_device_id: String(signedGrant.grantee_device_id),
    grantee_key_id: String(signedGrant.grantee_key_id),
    grantee_epoch: Number(signedGrant.grantee_epoch),
    role: String(signedGrant.role),
    expires_at: Number(signedGrant.expires_at),
  };
  try {
    const ok = crypto.verify(
      null,
      Buffer.concat([GRANT_SIGN_DOMAIN, Buffer.from(canonicalJson(canonical), 'utf8')]),
      ed25519PublicKeyFromB64Url(ownerSignPublicKey),
      Buffer.from(String(signedGrant.signature || ''), 'base64url')
    );
    return ok ? { valid: true } : { valid: false, reason: 'invalid_signature' };
  } catch {
    return { valid: false, reason: 'signature_verification_error' };
  }
}

/**
 * Manages active ephemeral session grants, in-memory Peer Keyring (isolated
 * from Account Trust Directory), TOFU Safety Number pinning, mandatory group-key
 * rotation on revoke/expiry, and single-active-turn owner preemption.
 */
export class EphemeralGrantBroker {
  constructor({ onRotateGroupKey = null, onPreemptTurn = null, nowFn = () => Math.floor(Date.now() / 1000) } = {}) {
    this._grants = new Map(); // grantId -> signedGrant
    this._ephemeralPeers = new Map(); // `${groupId}:${userId}:${deviceId}` -> peerKeyEntry
    this._tofuPins = new Map(); // `${groupId}:${userId}:${deviceId}` -> safetyNumber
    this._activeTurnBySession = new Map(); // sessionId -> { actor, userId, grantId }
    this._onRotateGroupKey = onRotateGroupKey;
    this._onPreemptTurn = onPreemptTurn;
    this._now = nowFn;
  }

  pinPeerKeyTofu({ groupId, userId, deviceId, keyId, epoch, signPublicKey, dhPublicKey }) {
    const mapKey = `${groupId}:${userId}:${deviceId}`;
    const safetyNumber = computeSafetyNumber({ keyId, signPublicKey, dhPublicKey, deviceId });
    const prevPin = this._tofuPins.get(mapKey);
    const keyChanged = Boolean(prevPin && prevPin !== safetyNumber);
    this._tofuPins.set(mapKey, safetyNumber);
    this._ephemeralPeers.set(mapKey, {
      groupId,
      userId,
      deviceId,
      keyId,
      epoch,
      signPublicKey,
      dhPublicKey,
      safetyNumber,
    });
    return { safetyNumber, keyChanged, previousSafetyNumber: prevPin || null };
  }

  getEphemeralPeer({ groupId, userId, deviceId }) {
    return this._ephemeralPeers.get(`${groupId}:${userId}:${deviceId}`) || null;
  }

  registerActiveGrant(signedGrant, ownerSignPublicKey) {
    const check = verifySessionGrant(signedGrant, ownerSignPublicKey, this._now());
    if (!check.valid) {
      const err = new Error(`Invalid session grant: ${check.reason}`);
      err.code = check.reason;
      throw err;
    }
    this._grants.set(signedGrant.grant_id, signedGrant);
    return signedGrant;
  }

  authorizeIncomingAction({ grantId, senderUserId, senderDeviceId, messageType, sessionId = null }) {
    const grant = this._grants.get(grantId);
    if (!grant) return { allowed: false, reason: 'grant_not_found' };
    if (Number(grant.expires_at) <= this._now()) {
      this.revokeGrant(grantId, { reason: 'expired' });
      return { allowed: false, reason: 'grant_expired' };
    }
    if (
      Number(grant.grantee_user_id) !== Number(senderUserId) ||
      String(grant.grantee_device_id) !== String(senderDeviceId)
    ) {
      return { allowed: false, reason: 'grant_sender_mismatch' };
    }
    if (grant.role === 'viewer' && !VIEWER_ALLOWED_TYPES.has(messageType)) {
      return { allowed: false, reason: 'viewer_read_only' };
    }
    if (grant.role === 'copilot' && !COPILOT_ALLOWED_TYPES.has(messageType)) {
      return { allowed: false, reason: 'owner_only_action' };
    }
    if (messageType !== 'e2ee.sessions.reset' && sessionId != null && String(sessionId) !== String(grant.session_id)) {
      return { allowed: false, reason: 'grant_session_mismatch' };
    }
    return { allowed: true, grant };
  }

  /**
   * Single-active-turn lock with owner preemption:
   * - Teammate Co-Pilot cannot start a turn while another turn is active.
   * - Owner can always preempt an active Co-Pilot turn immediately.
   */
  acquireTurn({ sessionId, actor, userId, grantId = null }) {
    const current = this._activeTurnBySession.get(sessionId);
    if (!current) {
      this._activeTurnBySession.set(sessionId, { actor, userId, grantId });
      return { acquired: true, preempted: false };
    }
    if (actor === 'owner') {
      if (current.actor === 'teammate' && typeof this._onPreemptTurn === 'function') {
        this._onPreemptTurn({ sessionId, preemptedTurn: current });
      }
      this._activeTurnBySession.set(sessionId, { actor: 'owner', userId, grantId: null });
      return { acquired: true, preempted: current.actor === 'teammate' };
    }
    return { acquired: false, reason: 'session_turn_busy', activeActor: current.actor };
  }

  releaseTurn(sessionId) {
    this._activeTurnBySession.delete(sessionId);
  }

  /**
   * Immediately revoke a grant and force group session key rotation for
   * forward secrecy against the removed teammate.
   */
  revokeGrant(grantId, { reason = 'revoked' } = {}) {
    const grant = this._grants.get(grantId);
    if (!grant) return { revoked: false, rotated: false };
    this._grants.delete(grantId);
    let rotated = false;
    if (typeof this._onRotateGroupKey === 'function') {
      this._onRotateGroupKey({
        sessionId: grant.session_id,
        revokedGrantId: grantId,
        revokedUserId: grant.grantee_user_id,
        reason,
      });
      rotated = true;
    }
    return { revoked: true, rotated, sessionId: grant.session_id };
  }

  listActiveGrants(sessionId = null) {
    const now = this._now();
    const result = [];
    for (const [grantId, grant] of this._grants.entries()) {
      if (Number(grant.expires_at) <= now) {
        this.revokeGrant(grantId, { reason: 'expired' });
        continue;
      }
      if (!sessionId || grant.session_id === sessionId) {
        result.push(grant);
      }
    }
    return result;
  }
}
