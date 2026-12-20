export function normalizeAgentWorkspacePath(raw) {
  let path = (raw || "").trim();
  let prefix = "";
  const scheme = path.indexOf("://");
  if (scheme >= 0) {
    prefix = path.slice(0, scheme + 3);
    path = path.slice(scheme + 3);
  } else {
    path = path.replaceAll("\\", "/");
    if (path.startsWith("//")) {
      prefix = "//";
      path = path.replace(/^\/+/, "");
    }
  }
  path = path.replace(/\/+/g, "/");
  if (path !== "/" && !/^[A-Za-z]:\/$/.test(path)) path = path.replace(/\/+$/, "");
  return prefix + path;
}
