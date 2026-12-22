"use strict";

const { mkdtempSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function finish(exitCode, payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(exitCode);
}

const targetPath = String(process.argv[2] || "").trim();
if (!targetPath) {
  finish(1, { ok: false, code: "WORKSPACE_PATH_REQUIRED", message: "Workspace path is required." });
}

let temporaryDirectory = "";
let exitCode = 0;
let payload = { ok: true };
try {
  // Exercise read/list permission first so TCC read prompts fire here.
  readdirSync(targetPath);
  // Then exercise create/write permission inside a uniquely named temp folder.
  temporaryDirectory = mkdtempSync(join(targetPath, ".originrouter-access-"));
  writeFileSync(join(temporaryDirectory, "write-check"), "originrouter preflight\n", {
    encoding: "utf8",
    flag: "wx",
  });
} catch (error) {
  exitCode = 1;
  payload = {
    ok: false,
    code: String(error?.code || "UNKNOWN"),
    message: String(error?.message || error),
  };
} finally {
  if (temporaryDirectory) {
    try {
      rmSync(temporaryDirectory, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // A failed cleanup does not invalidate a successful permission probe.
    }
  }
}

finish(exitCode, payload);
