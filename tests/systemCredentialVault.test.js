import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyKeyringError,
  SystemCredentialVault,
} from "../src/remoteEnvironment/credentialVault.js";

test("SystemCredentialVault distinguishes missing credentials from locked/unavailable keyring", async () => {
  const missingVault = new SystemCredentialVault({
    Entry: class {
      async getPassword() { return null; }
      async setPassword() {}
      async deleteCredential() {}
    },
  });
  await assert.rejects(
    () => missingVault.get("host-1"),
    (error) => error.code === "REMOTE_ENV_CREDENTIAL_MISSING",
  );

  const invalidJsonVault = new SystemCredentialVault({
    Entry: class {
      async getPassword() { return "not-json{"; }
      async setPassword() {}
      async deleteCredential() {}
    },
  });
  await assert.rejects(
    () => invalidJsonVault.get("host-1"),
    (error) => error.code === "REMOTE_ENV_CREDENTIAL_MISSING",
  );

  const lockedVault = new SystemCredentialVault({
    Entry: class {
      async getPassword() { throw new Error("SecurityError -25308: User interaction is not allowed"); }
      async setPassword() { throw new Error("keyring is locked"); }
      async deleteCredential() { throw new Error("org.freedesktop.Secret.Error.IsLocked"); }
    },
  });
  await assert.rejects(() => lockedVault.get("host-1"), { code: "REMOTE_ENV_SECRET_STORE_LOCKED" });
  await assert.rejects(() => lockedVault.put("host-1", { secret: "x" }), { code: "REMOTE_ENV_SECRET_STORE_LOCKED" });
  await assert.rejects(() => lockedVault.remove("host-1"), { code: "REMOTE_ENV_SECRET_STORE_LOCKED" });

  assert.equal(classifyKeyringError(new Error("unknown backend crash")).code, "REMOTE_ENV_SECRET_STORE_UNAVAILABLE");
});
