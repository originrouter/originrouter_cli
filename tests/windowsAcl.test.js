import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import {
  currentUserSid,
  directoryAclIsRestricted,
  parseIcaclsListingRestricted,
  resetWindowsAclCacheForTest,
  restrictDirectoryToCurrentUser,
  restrictDirectoryToCurrentUserOnce,
} from "../src/utils/windowsAcl.js";
import { ensureStateDir } from "../src/persistence/state.js";

const IS_WINDOWS = platform() === "win32";

// Pure icacls parser tests run on every platform.
{
  const hardenedZh = [
    "C:\\Users\\Cedric\\.originrouter CEDRIC\\Cedric:(OI)(CI)(F)",
    "                                  NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
    "",
    "已成功处理 1 个文件; 处理 0 个文件时失败",
  ].join("\r\n");
  assert.equal(parseIcaclsListingRestricted(hardenedZh), true);

  const hardenedWithMandatoryLabel = [
    "C:\\Users\\Cedric\\.originrouter CEDRIC\\Cedric:(OI)(CI)(F)",
    "                                  NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
    "                                  Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)",
  ].join("\r\n");
  assert.equal(parseIcaclsListingRestricted(hardenedWithMandatoryLabel), true);

  const inherited = [
    "C:\\Users\\Cedric\\.originrouter CEDRIC\\Cedric:(I)(OI)(CI)(F)",
    "                                  NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)",
  ].join("\r\n");
  assert.equal(parseIcaclsListingRestricted(inherited), false);

  const extraPrincipal = [
    "C:\\Users\\Cedric\\.originrouter CEDRIC\\Cedric:(OI)(CI)(F)",
    "                                  NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
    "                                  BUILTIN\\Users:(OI)(CI)(RX)",
  ].join("\r\n");
  assert.equal(parseIcaclsListingRestricted(extraPrincipal), false);
}

// Simulated Windows behavior: short-circuit on timeout/access-denied and
// memoize per directory per process so repeated hot-path calls never stall.
{
  resetWindowsAclCacheForTest();
  const calls = [];
  const timedOutSpawn = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "whoami") {
      return { status: 0, stdout: '"CEDRIC\\Cedric","S-1-5-21-1-2-3-1001"\r\n', stderr: "" };
    }
    return { status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" };
  };

  const first = restrictDirectoryToCurrentUserOnce("/tmp/fake-or-timeout", {
    spawn: timedOutSpawn,
    isWindows: true,
  });
  assert.equal(first.ok, false);
  assert.equal(first.reason, "icacls_timeout");
  assert.equal(first.errorCode, "ETIMEDOUT");
  // Must bail after the read-only icacls timeout instead of running a second
  // hanging icacls rewrite.
  assert.equal(calls.length, 2, "must run whoami + 1 icacls check, never a 2nd icacls after timeout");

  // Repeated hot-path calls for the same directory must be pure cache hits.
  for (let i = 0; i < 10; i += 1) {
    const again = restrictDirectoryToCurrentUserOnce("/tmp/fake-or-timeout", {
      spawn: timedOutSpawn,
      isWindows: true,
    });
    assert.equal(again.reason, "icacls_timeout");
  }
  assert.equal(calls.length, 2, "memoized failure must never respawn whoami/icacls");

  // Access denied (exit 5) must also bail out without a second icacls call.
  const deniedCalls = [];
  const deniedSpawn = (cmd, args) => {
    deniedCalls.push([cmd, args]);
    if (cmd === "whoami") {
      return { status: 0, stdout: '"CEDRIC\\Cedric","S-1-5-21-1-2-3-1001"\r\n', stderr: "" };
    }
    return { status: 5, stdout: "", stderr: "Access is denied." };
  };
  const denied = restrictDirectoryToCurrentUserOnce("/tmp/fake-or-denied", {
    spawn: deniedSpawn,
    isWindows: true,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "icacls_failed");
  assert.equal(denied.status, 5);
  assert.equal(deniedCalls.length, 2);

  // force: true re-checks (used when a deleted directory is recreated).
  restrictDirectoryToCurrentUserOnce("/tmp/fake-or-denied", {
    force: true,
    spawn: deniedSpawn,
    isWindows: true,
  });
  assert.equal(deniedCalls.length, 4);
  resetWindowsAclCacheForTest();
}

// Non-Windows: the module must be inert, never throwing and never claiming it
// changed anything. Every caller runs on all platforms.
if (!IS_WINDOWS) {
  const result = restrictDirectoryToCurrentUser(mkdtempSync(join(tmpdir(), "or-acl-")));
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.reason, "not_windows");
  // The read side reports "restricted" so callers do not warn on POSIX, where
  // the real protection is the 0700 mode bits.
  assert.equal(directoryAclIsRestricted("/tmp"), true);
}

if (IS_WINDOWS) {
  const sid = currentUserSid();
  assert.match(sid, /^S-1-[0-9-]+$/, "current user SID must resolve");

  const root = mkdtempSync(join(tmpdir(), "or-acl-"));
  const target = join(root, "state");
  mkdirSync(target, { recursive: true });

  const first = restrictDirectoryToCurrentUser(target);
  assert.equal(first.ok, true, `hardening failed: ${first.reason}`);
  assert.equal(first.changed, true, "a freshly created temp dir inherits a broader ACL");
  assert.equal(directoryAclIsRestricted(target), true, "ACL must read back as restricted");

  // Idempotent: the second call must detect the existing state and skip the
  // rewrite, which is what keeps ensureStateDir cheap on every command.
  const second = restrictDirectoryToCurrentUser(target);
  assert.equal(second.ok, true);
  assert.equal(second.changed, false, "repeat hardening must be a no-op");
  assert.equal(second.reason, "already_restricted");

  // A directory that does not exist must fail closed, not throw.
  const missing = restrictDirectoryToCurrentUser(join(root, "does-not-exist"));
  assert.equal(missing.ok, false);
}

// ensureStateDir must work on every platform and leave a usable directory
// behind even when hardening is impossible.
const previousHome = process.env.ORIGINROUTER_HOME;
try {
  const home = join(mkdtempSync(join(tmpdir(), "or-state-")), "home");
  process.env.ORIGINROUTER_HOME = home;
  const created = ensureStateDir();
  assert.equal(created, home);
  assert.equal(existsSync(home), true, "state dir must exist");
  assert.equal(existsSync(join(home, "logs")), true, "logs dir must exist");
  // Called twice, as real command paths do.
  assert.equal(ensureStateDir(), home);
  if (IS_WINDOWS) {
    assert.equal(directoryAclIsRestricted(home), true, "state dir must end up restricted");
  }
} finally {
  if (previousHome === undefined) delete process.env.ORIGINROUTER_HOME;
  else process.env.ORIGINROUTER_HOME = previousHome;
}

console.log("windows ACL tests ok");

{
  const userAndSystem = "C:\\state CONTOSO\\alice:(OI)(CI)(F)\n  NT AUTHORITY\\SYSTEM:(OI)(CI)(F)";
  assert.equal(parseIcaclsListingRestricted(userAndSystem), true);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  BUILTIN\\Administrators:(OI)(CI)(F)"), true);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  *S-1-5-32-544:(OI)(CI)(F)"), true);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  BUILTIN\\管理员:(OI)(CI)(F)"), true);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  CONTOSO\\Administrators:(OI)(CI)(F)"), false);
  const openDirectory = userAndSystem.replace("CONTOSO\\alice", "Everyone");
  assert.equal(parseIcaclsListingRestricted(openDirectory), false);
  assert.equal(parseIcaclsListingRestricted(openDirectory + "\n  BUILTIN\\Administrators:(OI)(CI)(F)"), false);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  BUILTIN\\Users:(OI)(CI)(F)"), false);
  assert.equal(parseIcaclsListingRestricted(userAndSystem + "\n  BUILTIN\\Administrators:(I)(OI)(CI)(F)"), false);
}
