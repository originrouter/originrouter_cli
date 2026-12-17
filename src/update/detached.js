import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI_ENTRY = fileURLToPath(new URL("../../bin/originrouter.js", import.meta.url));

export function spawnDetachedUpdate(args, { stateDir, env = process.env, spawnFn = spawn, onError = () => {} } = {}) {
  const child = spawnFn(process.execPath, [CLI_ENTRY, "update", ...args], {
    env: { ...env, ORIGINROUTER_HOME: stateDir, ORIGINROUTER_DISABLE_UPDATE_CHECK: "1" },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", onError);
  child.unref();
  return child;
}
