import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assessRegisteredWorkspaceForUnattended,
  assessUnattendedWorkspace,
  detectMacosFullDiskAccess,
  detectWindowsCfaState,
  osProtectionScopeForPath,
  preflightUnattendedWorkspaceAuthorization,
  preflightUnattendedWorkspaceAuthorizationAsync,
  requireRemoteWorkspacePathPreflight,
} from "../src/runtime/unattendedWorkspaceReadiness.js";

const noAccessCheck = { checkAccess: false };

test("macOS protected folders require local authorization before a remote Run", () => {
  const result = assessUnattendedWorkspace("/Users/alice/Desktop/project", {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
  });
  assert.equal(result.remote_eligible, false);
  assert.equal(result.code, "MACOS_TCC_PROTECTED_WORKSPACE");
  assert.equal(result.status, "requires_local_authorization");
  assert.equal(result.reason_category, "os_prompt");
  assert.equal(result.scope_id, "darwin:desktop");
  assert.equal(result.fda_granted, false);
  assert.match(result.action, /remote workspace authorize/);
  assert.match(result.action, /target device/);
  assert.match(result.action, /only if the operating system asks/);
});

test("macOS FDA granted bypasses TCC folder prompts", () => {
  const result = assessUnattendedWorkspace("/Users/alice/Desktop/project", {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: true,
  });
  assert.equal(result.remote_eligible, true);
  assert.equal(result.status, "ready");
  assert.equal(result.fda_granted, true);
  assert.equal(result.scope_id, "darwin:desktop");
});

test("detectMacosFullDiskAccess is fail-closed and never treats ENOENT as granted", () => {
  const attempted = [];
  const enoentAll = detectMacosFullDiskAccess({
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    open(path) {
      attempted.push(path);
      const err = new Error("missing");
      err.code = "ENOENT";
      throw err;
    },
    close() {},
  });
  assert.equal(enoentAll, false);
  assert.equal(attempted.length, 2);

  let closedFd = null;
  const ok = detectMacosFullDiskAccess({
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    open() { return 42; },
    close(fd) { closedFd = fd; },
  });
  assert.equal(ok, true);
  assert.equal(closedFd, 42);
});

test("macOS FDA-only directories return MACOS_FDA_REQUIRED", () => {
  const result = assessUnattendedWorkspace("/Users/alice/Library/Mail/V10", {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.remote_eligible, false);
  assert.equal(result.code, "MACOS_FDA_REQUIRED");
  assert.equal(result.reason_category, "os_denied");
  assert.ok(result.os_settings_hint);
});

test("macOS local development folders remain eligible", () => {
  const result = assessUnattendedWorkspace("/Users/alice/Developer/project", {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
  });
  assert.equal(result.remote_eligible, true);
  assert.equal(result.scope_id, null);
});

test("a locally authorized protected workspace becomes eligible only for the same runtime identity", () => {
  const workspace = {
    canonical_path: "/Users/alice/Desktop/project",
    unattended_authorized_at: "2026-08-21T00:00:00.000Z",
    unattended_authorization_subject: "/opt/homebrew/bin/node",
  };
  const common = {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
  };
  assert.equal(
    assessRegisteredWorkspaceForUnattended(workspace, {
      ...common,
      subject: "/opt/homebrew/bin/node",
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessRegisteredWorkspaceForUnattended(workspace, {
      ...common,
      subject: "/usr/local/bin/node",
    }).status,
    "requires_local_authorization",
  );
});

test("macOS scope grant covers sibling subfolders under Desktop until subject changes", () => {
  const scopeGrants = new Map([
    ["darwin:desktop", {
      scope_id: "darwin:desktop",
      device_id: "dev-1",
      subject: "/opt/homebrew/bin/node",
      granted_at: "2026-12-01T00:00:00.000Z",
    }],
  ]);
  const common = {
    ...noAccessCheck,
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
    scopeGrants,
    deviceId: "dev-1",
  };
  assert.equal(
    assessRegisteredWorkspaceForUnattended(
      { canonical_path: "/Users/alice/Desktop/sub1" },
      { ...common, subject: "/opt/homebrew/bin/node" },
    ).remote_eligible,
    true,
  );
  assert.equal(
    assessRegisteredWorkspaceForUnattended(
      { canonical_path: "/Users/alice/Desktop/sub2" },
      { ...common, subject: "/opt/homebrew/bin/node" },
    ).remote_eligible,
    true,
  );
  assert.equal(
    assessRegisteredWorkspaceForUnattended(
      { canonical_path: "/Users/alice/Desktop/sub2" },
      { ...common, subject: "/usr/local/bin/node" },
    ).status,
    "requires_local_authorization",
  );
});

test("Windows CFA off/audit allows Desktop/Documents/OneDrive; enabled blocks unless allowed; UNC always blocked", () => {
  const common = {
    ...noAccessCheck,
    platformName: "win32",
    homeDirectory: "C:\\Users\\alice",
    execPath: "C:\\Program Files\\nodejs\\node.exe",
  };
  assert.equal(
    assessUnattendedWorkspace("C:\\Users\\alice\\Desktop\\project", {
      ...common,
      windowsCfaState: { enabled: false, mode: 0, protectedFolders: [], allowedApplications: [] },
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessUnattendedWorkspace("C:\\Users\\alice\\Documents\\project", {
      ...common,
      windowsCfaState: { enabled: false, mode: 2, protectedFolders: [], allowedApplications: [] },
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessUnattendedWorkspace("C:\\Users\\alice\\Documents\\project", {
      ...common,
      windowsCfaState: { enabled: true, mode: 1, protectedFolders: [], allowedApplications: [] },
    }).code,
    "WINDOWS_PROTECTED_OR_SYNCED_WORKSPACE",
  );
  assert.equal(
    assessUnattendedWorkspace("C:\\Users\\alice\\OneDrive - Acme\\project", {
      ...common,
      env: { OneDriveCommercial: "C:\\Users\\alice\\OneDrive - Acme" },
      windowsCfaState: { enabled: true, mode: 1, protectedFolders: [], allowedApplications: [] },
    }).code,
    "WINDOWS_PROTECTED_OR_SYNCED_WORKSPACE",
  );
  assert.equal(
    assessUnattendedWorkspace("C:\\Users\\alice\\Documents\\project", {
      ...common,
      windowsCfaState: {
        enabled: true,
        mode: 1,
        protectedFolders: [],
        allowedApplications: ["c:\\program files\\nodejs\\node.exe"],
      },
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessUnattendedWorkspace("\\\\fileserver\\share\\project", {
      ...common,
      windowsCfaState: { enabled: false, mode: 0, protectedFolders: [], allowedApplications: [] },
    }).code,
    "WINDOWS_NETWORK_WORKSPACE",
  );

  const parsedEnabled = detectWindowsCfaState({
    platformName: "win32",
    execFileSyncFn(_cmd, args) {
      if (args.includes("EnableControlledFolderAccess")) {
        return "    EnableControlledFolderAccess    REG_DWORD    0x1\n";
      }
      return "";
    },
  });
  assert.equal(parsedEnabled.enabled, true);
  assert.equal(parsedEnabled.mode, 1);

  const parsedAudit = detectWindowsCfaState({
    platformName: "win32",
    execFileSyncFn(_cmd, args) {
      if (args.includes("EnableControlledFolderAccess")) {
        return "    EnableControlledFolderAccess    REG_DWORD    0x2\n";
      }
      return "";
    },
  });
  assert.equal(parsedAudit.enabled, false);
  assert.equal(parsedAudit.mode, 2);
});

test("Linux allows /mnt (WSL & local data mounts) while blocking interactive mounts", () => {
  const fakeMounts = () => [
    "C:\\ /mnt/c 9p rw,dirsync 0 0",
    "/dev/sdb1 /mnt/data ext4 rw 0 0",
    "gvfsd-fuse /run/user/1000/gvfs fuse.gvfsd-fuse rw 0 0",
    "//nas/share /srv/nas cifs rw 0 0",
  ].join("\n");
  assert.equal(
    assessUnattendedWorkspace("/mnt/c/Users/alice/project", {
      ...noAccessCheck,
      platformName: "linux",
      readFileSyncFn: fakeMounts,
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessUnattendedWorkspace("/mnt/data/project", {
      ...noAccessCheck,
      platformName: "linux",
      readFileSyncFn: fakeMounts,
    }).remote_eligible,
    true,
  );
  assert.equal(
    assessUnattendedWorkspace("/run/user/1000/gvfs/sftp:host=server/project", {
      ...noAccessCheck,
      platformName: "linux",
      readFileSyncFn: fakeMounts,
    }).code,
    "LINUX_INTERACTIVE_MOUNT_WORKSPACE",
  );
  assert.equal(
    assessUnattendedWorkspace("/srv/nas/project", {
      ...noAccessCheck,
      platformName: "linux",
      readFileSyncFn: fakeMounts,
    }).code,
    "LINUX_INTERACTIVE_MOUNT_WORKSPACE",
  );
  assert.equal(
    assessUnattendedWorkspace("/home/alice/Developer/project", {
      ...noAccessCheck,
      platformName: "linux",
      readFileSyncFn: fakeMounts,
    }).remote_eligible,
    true,
  );
});

test("an inaccessible otherwise-safe workspace is rejected on every platform", () => {
  const result = assessUnattendedWorkspace("/home/alice/Developer/project", {
    platformName: "linux",
    access() {
      const error = new Error("denied");
      error.code = "EACCES";
      throw error;
    },
  });
  assert.equal(result.code, "WORKSPACE_ACCESS_UNAVAILABLE");
  assert.equal(result.reason_category, "os_denied");
  assert.equal(result.os_error, "EACCES");
});

test("a remote directory request rejects protected paths without touching the filesystem", () => {
  assert.throws(() => requireRemoteWorkspacePathPreflight("/Users/alice/Desktop/project", {
    platformName: "darwin",
    homeDirectory: "/Users/alice",
    fdaGranted: false,
    access() {
      throw new Error("must not access a protected remote path");
    },
  }), { code: "TARGET_WORKSPACE_AUTHORIZATION_REQUIRED" });
  assert.equal(
    requireRemoteWorkspacePathPreflight("/Users/alice/Developer/project", {
      platformName: "darwin",
      homeDirectory: "/Users/alice",
      fdaGranted: false,
    }).remote_eligible,
    true,
  );
});

test("local authorization verifies a real write and removes its preflight directory", () => {
  const workspace = mkdtempSync(join(tmpdir(), "originrouter-preflight-test-"));
  try {
    preflightUnattendedWorkspaceAuthorization(workspace);
    assert.equal(
      readdirSync(workspace).some((entry) => entry.startsWith(".originrouter-access-")),
      false,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("async child-process probe succeeds, classifies EPERM, and times out with SIGKILL", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "originrouter-async-preflight-"));
  const fakeDir = mkdtempSync(join(tmpdir(), "originrouter-fake-probe-"));
  try {
    await preflightUnattendedWorkspaceAuthorizationAsync(workspace);
    assert.equal(
      readdirSync(workspace).some((entry) => entry.startsWith(".originrouter-access-")),
      false,
    );

    const { writeFileSync } = await import("node:fs");
    const deniedProbe = join(fakeDir, "denied.cjs");
    writeFileSync(deniedProbe, 'process.stdout.write(JSON.stringify({ok:false,code:"EPERM",message:"denied"})); process.exit(1);\n');
    await assert.rejects(
      () => preflightUnattendedWorkspaceAuthorizationAsync("/Users/alice/Desktop/proj", {
        probeScriptPath: deniedProbe,
        platformName: "darwin",
        homeDirectory: "/Users/alice",
      }),
      (error) => error.code === "MACOS_TCC_DENIED" && error.reasonCategory === "os_denied" && Boolean(error.osSettingsHint),
    );

    const hangProbe = join(fakeDir, "hang.cjs");
    writeFileSync(hangProbe, "setTimeout(() => {}, 60000);\n");
    let noticed = false;
    await assert.rejects(
      () => preflightUnattendedWorkspaceAuthorizationAsync(workspace, {
        probeScriptPath: hangProbe,
        promptNoticeMs: 20,
        timeoutMs: 120,
        onAwaitingPrompt: () => { noticed = true; },
      }),
      (error) => error.code === "OS_PROMPT_TIMED_OUT" && error.reasonCategory === "os_prompt",
    );
    assert.equal(noticed, true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("osProtectionScopeForPath returns expected scopes across platforms", () => {
  assert.equal(osProtectionScopeForPath("/Users/alice/Desktop/a", { platformName: "darwin", homeDirectory: "/Users/alice" }), "darwin:desktop");
  assert.equal(osProtectionScopeForPath("/Volumes/Ext/proj", { platformName: "darwin", homeDirectory: "/Users/alice" }), "darwin:volumes:Ext");
  assert.equal(osProtectionScopeForPath("/Users/alice/Library/Mail/V10", { platformName: "darwin", homeDirectory: "/Users/alice" }), null);
});
