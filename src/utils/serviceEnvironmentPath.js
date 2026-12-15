import { homedir, platform } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";

export function buildServiceEnvironmentPath({
  nodePath,
  cliPath,
  inheritedPath = process.env.PATH,
  currentPlatform = platform(),
  env = process.env,
} = {}) {
  const pathApi = currentPlatform === "win32" ? win32Path : posixPath;
  const separator = pathApi.delimiter;
  const inherited = String(inheritedPath || "")
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
  const fallbacks = currentPlatform === "win32"
    ? [
        env?.APPDATA ? win32Path.join(env.APPDATA, "npm") : "",
        env?.LOCALAPPDATA ? win32Path.join(env.LOCALAPPDATA, "agy", "bin") : "",
        env?.USERPROFILE ? win32Path.join(env.USERPROFILE, ".local", "bin") : "",
      ].filter(Boolean)
    : [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(homedir(), ".local", "bin"),
        join(homedir(), ".npm-global", "bin"),
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ];
  const entries = [
    nodePath ? pathApi.dirname(nodePath) : "",
    cliPath ? pathApi.dirname(cliPath) : "",
    ...inherited,
    ...fallbacks,
  ].filter(Boolean);
  const seen = new Set();
  return entries.filter((entry) => {
    const key = currentPlatform === "win32" ? entry.toLowerCase() : entry;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(separator);
}
