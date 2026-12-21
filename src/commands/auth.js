import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { revokeOAuthToken } from "../auth/originrouterAuthClient.js";
import {
  loginWithDeviceFlow,
  persistOAuthCredential,
} from "../auth/originrouterLogin.js";
import {
  DEFAULT_ORIGINROUTER_LOGIN_BASE_URL,
  configuredControlBaseUrl,
  DEFAULT_SURETY_BASE_URL,
} from "../config/providerRoutes.js";
import {
  commitDeviceE2eeIdentity,
  createDeviceE2eeIdentityCandidate,
  discardDeviceE2eeIdentityCandidate,
  isUsableDeviceE2eeIdentity,
  readDeviceE2eeIdentity,
  readDeviceE2eeIdentityCandidate,
  signCurrentDeviceRemoval,
  signDeviceE2eeEnrollment,
} from "../crypto/deviceE2eeIdentity.js";
import {
  getCliDeviceE2eeDirectory,
  getCliDeviceE2eeStatus,
  registerCliDeviceE2eeIdentity,
  removeCurrentCliDevice,
  signOutCurrentCliDevice,
} from "../security/deviceE2eeClient.js";
import {
  ensureDeviceE2eeDirectoryCacheMigrated,
  storeDeviceE2eeDirectoryCache,
} from "../security/deviceE2eeDirectoryCache.js";
import { createDpopFetch, ensureDpopRegistered } from "../security/dpopRegistration.js";
import {
  clearCodingAuthIfCurrent,
  readCodingAuth,
  sameCredentialSession,
} from "../persistence/codingAuth.js";
import { accountStateDir, isAccountStateDir } from "../persistence/accounts.js";
import {
  commitDeviceCandidate,
  createDeviceCandidate,
  discardDeviceCandidate,
  cliDeviceDisplayName,
  defaultDeviceDisplayName,
  ensureStateDir,
  isStaleDeviceId,
  readDaemonState,
  readDevice,
  updateDeviceDisplayName,
} from "../persistence/state.js";
import { liveDaemonPid } from "../daemon/daemonPrimitives.js";
import {
  installService,
  isServiceInstalled,
  restartService,
  startService,
  waitForRelayOnlineStatus,
} from "./service.js";
import { formatCliError, reportCliError } from "../runtime/cliErrors.js";
import { ensureFreshAccessToken } from "../runtime/oauthTokenRefresher.js";
import { OAUTH_RESOURCES } from "../runtime/authContract.js";
import { TelemetryQueue } from "../telemetry/telemetryQueue.js";

function discardPendingTelemetryForSession(stateDir, sessionId, accountScope = null) {
  if (!sessionId) return;
  let queue;
  try {
    const scopedDir = isAccountStateDir(stateDir) ? stateDir : accountStateDir(stateDir, accountScope);
    queue = new TelemetryQueue({ stateDir: scopedDir });
    queue.dropPendingForAccount(sessionId, "account_logged_out");
  } catch {
    // Logout must still clear credentials when a local telemetry database is
    // unavailable or damaged.
  } finally {
    queue?.close();
  }
}

function parseFlag(args, name) {
  for (let index = 0; index < args.length; index++) {
    if (args[index] === `--${name}` && index + 1 < args.length) return args[index + 1];
    if (args[index].startsWith(`--${name}=`)) return args[index].slice(name.length + 3);
  }
  return undefined;
}

function mask(token) {
  return typeof token === "string" && token.length > 8
    ? `${token.slice(0, 6)}****${token.slice(-4)}`
    : "(none)";
}

function expiry(value) {
  return typeof value === "number" ? new Date(value).toISOString() : "(unknown)";
}

const INVALID_STORED_LOGIN_CODES = new Set([
  "invalid_grant",
  "invalid_token",
  "expired_token",
  "access_denied",
  "token_revoked",
  "session_revoked",
  "OAUTH_REFRESH_EXPIRED",
  "OAUTH_RESOURCE_TOKEN_MISSING",
]);

export function storedLoginIsInvalid(error) {
  if (INVALID_STORED_LOGIN_CODES.has(error?.code)) return true;
  // Surety uses HTTP 400/401/403 for terminal OAuth credential failures.
  // Connectivity, rate-limit and server failures must preserve the local
  // credential because they do not prove that the session is invalid.
  return [400, 401, 403].includes(Number(error?.status));
}

export async function inspectStoredLogin({
  stateDir,
  fetchFn = globalThis.fetch,
} = {}) {
  const stored = readCodingAuth(stateDir);
  if (!stored) {
    // Also removes a malformed credential file that readCodingAuth rejected.
    if (!await clearCodingAuthIfCurrent(stateDir, null)) {
      throw Object.assign(new Error('Account changed during login inspection'), { code: 'account_changed' });
    }
    return { state: "missing", credential: null };
  }
  try {
    const credential = await ensureFreshAccessToken({
      stateDir,
      forceRefresh: true,
      fetchFn,
    });
    return { state: "active", credential };
  } catch (error) {
    if (!storedLoginIsInvalid(error)) throw error;
    discardPendingTelemetryForSession(stateDir, stored.sessionId, stored.accountScope);
    if (!await clearCodingAuthIfCurrent(stateDir, stored)) {
      throw Object.assign(new Error('Account changed during login inspection'), { code: 'account_changed' });
    }
    return { state: "invalid", credential: null, error };
  }
}

// Unlike `inspectStoredLogin`, this is safe for diagnostics: an invalid
// server-side session is reported but never removes the local credential.
export async function verifyStoredLogin({
  stateDir,
  fetchFn = globalThis.fetch,
} = {}) {
  const stored = readCodingAuth(stateDir);
  if (!stored) return { state: "missing", credential: null };
  try {
    // Verify every resource token. The daemon's remote-device path uses the
    // relay resource, so refreshing only the control token can report a
    // successful login while the relay remains expired and unusable.
    let credential = stored;
    for (const resource of Object.values(OAUTH_RESOURCES)) {
      credential = await ensureFreshAccessToken({
        stateDir,
        resource,
        forceRefresh: true,
        fetchFn,
      });
    }
    return { state: "active", credential };
  } catch (error) {
    return {
      state: storedLoginIsInvalid(error) ? "invalid" : "unavailable",
      credential: null,
      error,
    };
  }
}

export function formatLoginServiceHint({
  serviceInstalled = isServiceInstalled(),
  daemonPid = liveDaemonPid(readDaemonState()),
} = {}) {
  if (daemonPid != null) return null;
  if (!serviceInstalled) {
    return "Service: not installed — run `originrouter setup` (or `originrouter service install && originrouter service start`) so this device appears online in the App.";
  }
  return "Service: not running — run `originrouter service start` so this device appears online in the App.";
}

export function formatRelayOnlineSummary(relay, { registeredTrustStatus = null } = {}) {
  if (registeredTrustStatus === "pending") {
    return relay?.connected
      ? "Service: running (connected; approve this device in the OriginRouter App to finish encryption setup)"
      : "Service: running (waiting for device approval in the OriginRouter App to finish encryption setup)";
  }
  if (relay?.connected) {
    return "Service: running (online — visible in the OriginRouter App)";
  }
  if (relay?.authState === "disabled") {
    return "Service: running (local-only mode; cloud relay is disabled)";
  }
  if (relay?.authError) {
    return `Service: running (connecting to OriginRouter Cloud: ${relay.authError})`;
  }
  return "Service: running (connecting to OriginRouter Cloud...)";
}

export async function reconcileServiceAfterLogin({
  stateDir = null,
  currentPlatform = platform(),
  defaultStateDir = join(homedir(), ".originrouter"),
  alreadySignedIn = false,
  registeredTrustStatus = null,
  skipService = process.env.ORIGINROUTER_SKIP_LOGIN_SERVICE === "1",
  isInteractive = Boolean(process.stdin?.isTTY && process.stdout?.isTTY),
  isServiceInstalledFn = isServiceInstalled,
  daemonPidFn = () => liveDaemonPid(readDaemonState()),
  installServiceFn = installService,
  startServiceFn = startService,
  restartServiceFn = restartService,
  waitForRelayStatusFn = waitForRelayOnlineStatus,
  log = console.log,
} = {}) {
  if (skipService) return { action: "skipped" };
  // On macOS/Linux, launchd and systemd always manage ~/.originrouter rather
  // than an isolated ORIGINROUTER_HOME. Never restart the host's default
  // service when a caller or test explicitly targets a different stateDir.
  if (
    stateDir
    && currentPlatform !== "win32"
    && resolve(stateDir) !== resolve(defaultStateDir)
  ) {
    return { action: "custom_state_dir" };
  }
  const serviceInstalled = Boolean(isServiceInstalledFn());
  const daemonPid = daemonPidFn();

  if (alreadySignedIn && daemonPid != null) {
    return { action: "already_running", daemonPid };
  }

  if (serviceInstalled) {
    try {
      if (alreadySignedIn) {
        await startServiceFn();
      } else {
        await restartServiceFn();
      }
      const relay = await waitForRelayStatusFn({ timeoutMs: 4_000 });
      log(formatRelayOnlineSummary(relay, { registeredTrustStatus }));
      return { action: alreadySignedIn ? "started" : "restarted", relay };
    } catch (error) {
      const message = String(error?.message || error);
      const recovery = alreadySignedIn ? "originrouter service start" : "originrouter service restart";
      log(`Service: could not ${alreadySignedIn ? "start" : "restart"} automatically (${message}).`);
      log(`Run \`${recovery}\` so this device appears online in the App.`);
      return { action: "failed", error: message };
    }
  }

  if (daemonPid != null) {
    log(
      `Service: unmanaged foreground daemon detected (pid ${daemonPid}); `
      + "restart it with `originrouter daemon` or install the background service with `originrouter setup`.",
    );
    return { action: "foreground_daemon", daemonPid };
  }

  if (!isInteractive) {
    const hint = formatLoginServiceHint({ serviceInstalled: false, daemonPid: null });
    if (hint) log(hint);
    return { action: "hint" };
  }

  log("Installing and starting OriginRouter background service...");
  try {
    await installServiceFn();
    await startServiceFn();
    const relay = await waitForRelayStatusFn({ timeoutMs: 4_000 });
    log(formatRelayOnlineSummary(relay, { registeredTrustStatus }));
    return { action: "installed_and_started", relay };
  } catch (error) {
    const message = String(error?.message || error);
    log(`Service: automatic setup did not complete (${message}).`);
    const hint = formatLoginServiceHint({ serviceInstalled: false, daemonPid: null });
    if (hint) log(hint);
    return { action: "failed", error: message };
  }
}

export async function handleLogin(args, {
  fetchFn = globalThis.fetch,
  reconcileServiceFn = reconcileServiceAfterLogin,
} = {}) {
  const stateDir = ensureStateDir();
  const suretyBaseUrl = parseFlag(args, "surety-url") ||
    process.env.SURETY_BASE_URL || DEFAULT_SURETY_BASE_URL;
  const loginBaseUrl = parseFlag(args, "login-url") ||
    process.env.ORIGINROUTER_LOGIN_URL || DEFAULT_ORIGINROUTER_LOGIN_BASE_URL;
  const requestedDeviceName = parseFlag(args, "device-name");
  let storedLogin;
  try {
    storedLogin = await inspectStoredLogin({ stateDir, fetchFn });
  } catch (error) {
    formatCliError(error);
    return;
  }
  if (storedLogin.state === "active") {
    const credential = storedLogin.credential;
    console.log("Already signed in to OriginRouter.");
    console.log(`Device:  ${credential.deviceName || credential.deviceId}`);
    console.log("Run `originrouter auth status` to view the session.");
    await reconcileServiceFn({ stateDir, alreadySignedIn: true });
    return;
  }
  if (storedLogin.state === "invalid") {
    console.log("The previous sign-in is no longer valid. Starting a new sign-in.");
  }

  const storedDevice = readDevice();
  // `local-dev` was a pre-device-identity placeholder. Keep the old formal
  // record untouched until the replacement login succeeds, but never send it
  // to Surety as a new authorization identity.
  const installedDevice = storedDevice && !isStaleDeviceId(storedDevice.deviceId)
    ? storedDevice
    : null;
  const device = installedDevice ?? createDeviceCandidate(stateDir, {
    displayName: requestedDeviceName
      ? cliDeviceDisplayName(requestedDeviceName)
      : undefined,
  });
  let enrollmentIdentity = null;
  let enrollmentScope = null;
  let candidateNeedsCommit = false;
  let recoveryCandidatePending = false;
  const deviceNeedsCommit = installedDevice == null;
  try {
    const credential = await loginWithDeviceFlow({
      suretyBaseUrl,
      loginBaseUrl,
      controlBaseUrl: configuredControlBaseUrl(),
      deviceId: device.deviceId,
      deviceName:
        (requestedDeviceName && cliDeviceDisplayName(requestedDeviceName)) ||
        device.displayName ||
        defaultDeviceDisplayName(),
      e2eeIdentity: async (accountScope, context = {}) => {
        enrollmentScope = accountScope;
        let stored = null;
        let pending = null;
        try {
          const candidate = readDeviceE2eeIdentity(stateDir, { accountScope });
          stored = isUsableDeviceE2eeIdentity(candidate) ? candidate : null;
        } catch {
          // Malformed or incomplete private material is handled like a lost
          // key. Keep the file until a replacement is accepted and committed.
        }
        try {
          pending = readDeviceE2eeIdentityCandidate(stateDir, { accountScope });
        } catch {
          // Candidate creation below replaces malformed pending material using
          // the continuity metadata returned by the server.
        }
        const matching = stored
          && stored.public_identity.device_id === device.deviceId
          ? stored
          : null;
        const pendingUsable = pending
          && pending.public_identity.device_id === device.deviceId
          ? pending
          : null;
        const recoveryInfo = context?.recoveryInfo?.data || context?.recoveryInfo || null;
        const recoveryRequired = Boolean(
          recoveryInfo?.recovery_required &&
          recoveryInfo?.previous_key_id &&
          Number(recoveryInfo?.previous_key_version) > 0,
        );
        if (pendingUsable) {
          enrollmentIdentity = pendingUsable;
        } else if (matching) {
          enrollmentIdentity = matching;
        } else if (recoveryRequired) {
          enrollmentIdentity = createDeviceE2eeIdentityCandidate(stateDir, {
            deviceId: device.deviceId,
            accountScope,
            keyVersion: Number(recoveryInfo.previous_key_version) + 1,
            previousKeyId: recoveryInfo.previous_key_id,
          });
        } else {
          enrollmentIdentity = createDeviceE2eeIdentityCandidate(stateDir, {
            deviceId: device.deviceId,
            accountScope,
          });
        }
        candidateNeedsCommit = pendingUsable != null || matching == null;
        recoveryCandidatePending =
          pendingUsable?.recovery_candidate === true || recoveryRequired;
        return enrollmentIdentity;
      },
      signEnrollmentChallenge: (challenge, _accountScope, identity) =>
        signDeviceE2eeEnrollment(identity || enrollmentIdentity, challenge),
      noBrowser: args.includes("--no-browser"),
      fetchFn,
    });
    if (deviceNeedsCommit) commitDeviceCandidate(device, stateDir);
    if (requestedDeviceName) {
      updateDeviceDisplayName(requestedDeviceName, stateDir);
    }
    if (candidateNeedsCommit) {
      commitDeviceE2eeIdentity(stateDir, enrollmentIdentity, { accountScope: enrollmentScope });
    }
    await persistOAuthCredential({ stateDir, credential });
    const e2ee = readDeviceE2eeIdentity(stateDir, { accountScope: credential.accountScope || enrollmentScope });
    const controlFetch = createDpopFetch({stateDir, fetchFn, accountScope: credential.accountScope || enrollmentScope});
    let registered = null;
    let registrationError = null;
    let dpop = { status: "skipped" };
    try {
      dpop = await ensureDpopRegistered({
        stateDir,
        controlBaseUrl: configuredControlBaseUrl(),
        accessToken: credential.accessTokens.control.token,
        deviceId: credential.deviceId,
        accountScope: credential.accountScope || enrollmentScope,
        fetchFn,
      });
    } catch (error) {
      dpop = { status: "failed", code: error?.code || error?.message };
    }
    try {
      registered = await registerCliDeviceE2eeIdentity({
        controlBaseUrl: configuredControlBaseUrl(),
        accessToken: credential.accessTokens.control.token,
        identity: e2ee.public_identity,
        fetchFn: controlFetch,
      });
      const directory = await getCliDeviceE2eeDirectory({
        controlBaseUrl: configuredControlBaseUrl(),
        accessToken: credential.accessTokens.control.token,
        fetchFn: controlFetch,
      });
      storeDeviceE2eeDirectoryCache(stateDir, directory, {
        namespace: ensureDeviceE2eeDirectoryCacheMigrated(stateDir, credential),
      });
    } catch (error) {
      registrationError = error;
    }
    // The DPoP key is anchored to the identity registered just above, so it
    // can only be registered once that has happened. A device that cannot
    // register one — a server that has never heard of it, a device with no
    // identity — stays on bearer tokens, which is where it started.
    console.log(`Device:  ${credential.deviceId}`);
    console.log(`Session: ${credential.sessionId}`);
    console.log(`Encryption key fingerprint: ${e2ee.public_identity.key_id}`);
    const registrationDetail = registrationError?.message
      || (registrationError?.code ? String(registrationError.code).replaceAll("_", " ") : "server unavailable");
    console.log(`Device encryption: ${registered
      ? registered.trust_status === "pending"
        ? "waiting for approval in the App"
        : "trusted"
      : `identity saved locally; registration pending (${registrationDetail})`}`);
    const dpopDetail = dpop.status === "active"
      ? "enabled"
      : dpop.status === "disabled"
        ? "disabled"
        : `not enabled (${String(dpop.code || dpop.status || "unavailable").replaceAll("_", " ")})`;
    console.log(`Device proof (DPoP): ${dpopDetail}`);
    if (registered?.trust_status === "pending") {
      console.log("Compare this fingerprint with the pending-device entry in the App before approving it.");
    }
    await reconcileServiceFn({
      stateDir,
      alreadySignedIn: false,
      registeredTrustStatus: registered?.trust_status || null,
    });
  } catch (error) {
    if (error?.code === "device_flow_denied") {
      // A denied authorization is account/request scoped. Never delete the
      // installed account key or installation-wide device.json here: the
      // user may simply have pressed Cancel, and other accounts may still
      // rely on the same stable device identity.
      discardDeviceE2eeIdentityCandidate(stateDir, { accountScope: enrollmentScope });
      discardDeviceCandidate(stateDir);
    } else if (!recoveryCandidatePending) {
      discardDeviceE2eeIdentityCandidate(stateDir, { accountScope: enrollmentScope });
      discardDeviceCandidate(stateDir);
    }
    formatCliError(error);
  }
}

export async function handleLogout(args = []) {
  const stateDir = ensureStateDir();
  const stored = readCodingAuth(stateDir);
  if (!stored) {
    console.log("Not logged in.");
    return;
  }
  if (args.includes("--remove-device")) {
    const device = readDevice();
    const identity = readDeviceE2eeIdentity(stateDir, { accountScope: stored.accountScope });
    if (!device || !identity) {
      reportCliError("This device identity is incomplete.", {
        next: "Run `originrouter logout` to clear the local session, then sign in again.",
      });
      return;
    }
    try {
      const fresh = await ensureFreshAccessToken({ stateDir });
      if (!sameCredentialSession(fresh, stored)) {
        throw Object.assign(new Error('Account changed during sign-out'), { code: 'account_changed' });
      }
      const controlBaseUrl = configuredControlBaseUrl();
      let accountEpoch;
      try {
        const status = await getCliDeviceE2eeStatus({
          controlBaseUrl,
          accessToken: fresh.accessTokens.control.token,
        });
        accountEpoch = Number(status?.policy?.epoch);
      } catch {
        // The signed removal still carries the stable identity epoch when the
        // status endpoint is temporarily unavailable; the server accepts the
        // legacy value for compatibility.
      }
      await removeCurrentCliDevice({
        controlBaseUrl,
        accessToken: fresh.accessTokens.control.token,
        signedRemoval: signCurrentDeviceRemoval(identity, { accountEpoch }),
      });
      discardPendingTelemetryForSession(stateDir, stored.sessionId, stored.accountScope);
      if (!await clearCodingAuthIfCurrent(stateDir, stored)) {
        console.log('The previous session was removed; a newer login remains active.');
        return;
      }
      // --remove-device revokes this account's binding/session only. Keep both
      // the installation-scoped private key and the stable installation device
      // id for a later account login. A separate explicit reset command is
      // required to destroy the device identity.
      console.log("Signed out and removed this device from the account.");
      console.log("A later sign-in will re-register this installation.");
    } catch (error) {
      formatCliError(error);
    }
    return;
  }
  let signedOutThroughControl = false;
  try {
    const fresh = await ensureFreshAccessToken({ stateDir });
    if (!sameCredentialSession(fresh, stored)) {
      throw Object.assign(new Error('Account changed during sign-out'), { code: 'account_changed' });
    }
    await signOutCurrentCliDevice({
      controlBaseUrl: configuredControlBaseUrl(),
      accessToken: fresh.accessTokens.control.token,
    });
    signedOutThroughControl = true;
  } catch (error) {
    const detail = error?.message || (error?.code ? String(error.code).replaceAll("_", " ") : "server unreachable");
    console.warn(`Warning: could not notify the server during sign-out (${detail}). Local credentials will still be cleared.`);
  }
  if (!signedOutThroughControl) {
    const latest = readCodingAuth(stateDir);
    const latestStored = sameCredentialSession(latest, stored) ? latest : stored;
    try {
      await revokeOAuthToken({
        revocationEndpoint: latestStored.revocationEndpoint,
        token: latestStored.refreshToken,
      });
    } catch (error) {
      const detail = error?.message || (error?.code ? String(error.code).replaceAll("_", " ") : "server unreachable");
      console.warn(`Warning: could not revoke the remote sign-in token (${detail}). Local credentials will still be cleared.`);
    }
  }
  discardPendingTelemetryForSession(stateDir, stored.sessionId, stored.accountScope);
  const cleared = await clearCodingAuthIfCurrent(stateDir, stored);
  if (!cleared) {
    console.log('The previous session was signed out; a newer login remains active.');
    return;
  }
  console.log(
    "Logged out. This device remains trusted and this account's local routes are preserved for a later sign-in.",
  );
}

function handleAuthStatus() {
  const stored = readCodingAuth(ensureStateDir());
  if (!stored) {
    console.log("Not logged in.");
    return;
  }
  console.log("Logged in (OriginRouter OAuth)");
  console.log(`Device:  ${stored.deviceId}`);
  console.log(`Session: ${stored.sessionId}`);
  console.log(`Refresh: ${mask(stored.refreshToken)} (expires ${expiry(stored.refreshExpiresAt)})`);
  for (const [resource, token] of Object.entries(stored.accessTokens)) {
    console.log(`${resource}: ${mask(token.token)} (expires ${expiry(token.expiresAt)})`);
  }
}

async function handleAuthVerify() {
  const result = await verifyStoredLogin({ stateDir: ensureStateDir() });
  if (result.state === "active") {
    console.log("OriginRouter login verified with Surety.");
    return;
  }
  if (result.state === "missing") {
    console.log("Not logged in.");
    process.exitCode = 1;
    return;
  }
  if (result.state === "invalid") {
    console.log(`OriginRouter login is no longer valid: ${result.error?.message || "refresh token rejected"}`);
    console.log("Run `originrouter login` to sign in again. Your local credential was kept unchanged.");
    process.exitCode = 1;
    return;
  }
  console.log(`OriginRouter login could not be verified: ${result.error?.message || "network or service unavailable"}`);
  console.log("Your local credential was kept unchanged. Check connectivity and try again.");
  process.exitCode = 1;
}

export async function handleAuthCommand(args) {
  const [sub] = args;
  if (!sub || sub === "--help" || sub === "-h") {
    console.log("OriginRouter auth subcommands:");
    console.log("  status    Show the local OAuth session without contacting a server.");
    console.log("  verify    Refresh and verify the session with Surety without clearing it on failure.");
    return;
  }
  if (sub === "status") return handleAuthStatus();
  if (sub === "verify") return handleAuthVerify();
  reportCliError(`Unknown auth subcommand: ${sub}`, {
    next: "Run `originrouter --help` for usage.",
  });
}
