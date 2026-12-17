import { readConfig } from "../persistence/state.js";
import { isServiceInstalled, isServiceStoppedByUser } from "../commands/service.js";
import {
  cachedUpdateStatus, checkForUpdate, isUpdateCheckDisabledByEnv, UPDATE_CHECK_INTERVAL_MS,
} from "./checker.js";
import { inspectUpdateActivity, stageManagedUpdate } from "./coordinator.js";
import { spawnDetachedUpdate } from "./detached.js";
import { detectInstallContext } from "./installContext.js";
import { updateChannelFromConfig, updateModeFromConfig } from "./settings.js";
import { readUpdateState } from "./state.js";

const JITTER_MS = 10 * 60_000;
const IDLE_POLL_MS = 60_000;
const IDLE_REQUIRED_MS = 3 * 60_000;

export class DaemonUpdateScheduler {
  constructor({
    stateDir,
    readConfigFn = readConfig,
    installContextFn = detectInstallContext,
    checkForUpdateFn = checkForUpdate,
    stageManagedUpdateFn = stageManagedUpdate,
    inspectUpdateActivityFn = inspectUpdateActivity,
    isServiceInstalledFn = isServiceInstalled,
    isServiceStoppedByUserFn = isServiceStoppedByUser,
    spawnDetachedApplyFn = (action) => spawnDetachedUpdate([action, "--automatic"], { stateDir }),
    onStatusChanged,
    env = process.env,
    now = Date.now,
    random = Math.random,
  }) {
    Object.assign(this, {
      stateDir, readConfigFn, installContextFn, checkForUpdateFn, stageManagedUpdateFn,
      inspectUpdateActivityFn, isServiceInstalledFn, isServiceStoppedByUserFn,
      spawnDetachedApplyFn, onStatusChanged, env, now, random,
    });
    this.running = false;
    this.idleSinceMs = null;
    this.idleTarget = null;
    this.checkPending = null;
    this.staging = null;
    this.pollingIdle = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.scheduleCheck(30_000);
    this.idleTimer = setInterval(() => { void this.checkIdle().catch(() => {}); }, IDLE_POLL_MS);
    this.idleTimer.unref?.();
  }

  stop() {
    this.running = false;
    clearTimeout(this.checkTimer);
    clearInterval(this.idleTimer);
    this.idleSinceMs = null;
    this.idleTarget = null;
  }

  scheduleCheck(delay) {
    clearTimeout(this.checkTimer);
    if (!this.running) return;
    this.checkTimer = setTimeout(() => { void this.runScheduledCheck(); }, delay);
    this.checkTimer.unref?.();
  }

  async runScheduledCheck() {
    let delay = UPDATE_CHECK_INTERVAL_MS + Math.floor(this.random() * JITTER_MS);
    try {
      const config = this.readConfigFn();
      if (updateModeFromConfig(config) === "off" || isUpdateCheckDisabledByEnv(this.env)) return;
      await this.check({ force: false, config });
    } catch {
      // The checker persists the next allowed attempt and the error.
    } finally {
      const backoff = Date.parse(readUpdateState(this.stateDir).next_check_after ?? "") - this.now();
      if (Number.isFinite(backoff) && backoff > 0) delay = backoff;
      this.scheduleCheck(delay);
    }
  }

  async triggerCheckNow() {
    try {
      return await this.check({ force: true, config: this.readConfigFn() });
    } finally {
      const delay = Date.parse(readUpdateState(this.stateDir).next_check_after ?? "") - this.now();
      this.scheduleCheck(Number.isFinite(delay) && delay > 0
        ? delay : UPDATE_CHECK_INTERVAL_MS + Math.floor(this.random() * JITTER_MS));
    }
  }

  async check({ force, config }) {
    const channel = updateChannelFromConfig(config);
    while (this.checkPending) {
      if (this.checkPending.channel === channel && (!force || this.checkPending.force)) {
        return this.checkPending.promise;
      }
      await this.checkPending.promise.catch(() => {});
    }

    const stateDir = this.stateDir;
    const installContext = this.installContextFn();
    const check = { channel, force };
    check.promise = (async () => {
      try {
        const status = await this.checkForUpdateFn({ stateDir, config, installContext, force, env: this.env });
        if (this.running && !isUpdateCheckDisabledByEnv(this.env)) this.maybeStage(status, installContext);
        return status;
      } finally {
        if (this.checkPending === check) this.checkPending = null;
        this.notify();
      }
    })();
    this.checkPending = check;
    return check.promise;
  }

  notify() {
    void Promise.resolve().then(() => this.onStatusChanged?.()).catch(() => {});
  }

  maybeStage(status, installContext) {
    const config = this.readConfigFn();
    if (updateModeFromConfig(config) !== "auto" || updateChannelFromConfig(config) !== status.channel
      || !status.update_available || status.update_in_progress || this.staging
      || installContext.method !== "managed" || !installContext.writable
      || status.staged_version === status.latest_version || status.failed_versions.includes(status.latest_version)) return;
    this.staging = this.stageManagedUpdateFn({
      stateDir: this.stateDir, config, installContext, targetVersion: status.latest_version,
    });
    this.notify();
    void this.staging.catch(() => {}).finally(() => {
      this.staging = null;
      this.notify();
    });
  }

  async checkIdle() {
    if (this.pollingIdle) return;
    const config = this.readConfigFn();
    const installContext = this.installContextFn();
    const status = cachedUpdateStatus({ stateDir: this.stateDir, config, installContext });
    const managed = installContext.method === "managed";
    const target = managed && status.state === "ready_to_activate"
      ? status.staged_version : !managed && status.update_available ? status.latest_version : null;
    if (!status.can_auto_update || status.mode !== "auto" || isUpdateCheckDisabledByEnv(this.env)
      || !target || status.update_in_progress || status.failed_versions.includes(target)
      || !this.isServiceInstalledFn() || this.isServiceStoppedByUserFn(this.stateDir)) {
      this.idleSinceMs = null;
      this.idleTarget = null;
      return;
    }
    this.pollingIdle = true;
    try {
      const activity = await this.inspectUpdateActivityFn({ stateDir: this.stateDir });
      if (activity.active) {
        this.idleSinceMs = null;
        return;
      }
      if (this.idleTarget !== target) {
        this.idleSinceMs = null;
        this.idleTarget = target;
      }
      this.idleSinceMs ??= this.now();
      if (this.now() - this.idleSinceMs >= IDLE_REQUIRED_MS) {
        this.idleSinceMs = null;
        await this.spawnDetachedApplyFn(managed ? "__apply-staged" : "__run-remote-install");
      }
    } finally {
      this.pollingIdle = false;
    }
  }
}
