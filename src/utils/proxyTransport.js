import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { platform } from "node:os";
import { connect as connectTls } from "node:tls";
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { inheritSystemProxyEnv } from "./systemProxy.js";

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const HTTP_PROTOCOLS = ["http:", "https:"];
const SOCKS_PROTOCOLS = ["socks:", "socks5:", "socks5h:"];
const proxyProtocols = ["HTTP", "HTTPS", "ALL"];

function parseProxyUrl(value, protocols) {
  try {
    const url = new URL(value);
    if (url.hostname && protocols.includes(url.protocol)) return url;
  } catch {}
  return null;
}

export function maskProxyUrl(proxyUrl) {
  try {
    const url = new URL(proxyUrl);
    if (url.username || url.password) return url.protocol + "//***@" + url.host;
    return proxyUrl;
  } catch {
    return "[invalid proxy URL]";
  }
}

export function resolveDaemonProxyConfig({ env = process.env, currentPlatform = platform(), exec } = {}) {
  const resolved = inheritSystemProxyEnv(env, currentPlatform, { exec });
  const http = parseProxyUrl(resolved.HTTP_PROXY, HTTP_PROTOCOLS) ? resolved.HTTP_PROXY : null;
  const https = parseProxyUrl(resolved.HTTPS_PROXY, HTTP_PROTOCOLS) ? resolved.HTTPS_PROXY : null;
  const httpProxy = https || http;
  const socks = !httpProxy && proxyProtocols
    .map((key) => parseProxyUrl(resolved[key + "_PROXY"], SOCKS_PROTOCOLS))
    .find(Boolean);
  const explicit = proxyProtocols.some((key) => env[key + "_PROXY"] || env[key.toLowerCase() + "_proxy"]);
  const source = httpProxy || socks
    ? explicit ? "env" : env.ORIGINROUTER_PROXY ? "originrouter_proxy" : "system"
    : "none";
  const noProxy = [...new Set([
    ...String(resolved.NO_PROXY || "").split(/[,\s]+/).filter(Boolean),
    ...LOOPBACK,
  ])];
  return { httpProxy, http, https, noProxy, unsupportedSocks: socks ? maskProxyUrl(socks.href) : null, source };
}

function normalizeHost(value) {
  return value.toLowerCase().replace(/^\[|\]$|\.$/g, "");
}

export function shouldBypassProxy(targetUrl, noProxyList = []) {
  let host;
  try {
    host = new URL(targetUrl).hostname;
  } catch {
    host = String(targetUrl || "");
  }
  host = normalizeHost(host);
  if (LOOPBACK.includes(host)) return true;
  return noProxyList.some((entry) => {
    const rule = normalizeHost(String(entry).trim());
    if (rule === "*" || rule === host) return true;
    return rule.startsWith(".") && (host === rule.slice(1) || host.endsWith(rule));
  });
}

export function createHttpConnectWebSocketAgent(proxyUrl, { noProxy = [], timeoutMs = 15_000 } = {}) {
  const proxy = new URL(proxyUrl);
  const request = proxy.protocol === "https:" ? https.request : http.request;
  const credentials = proxy.username || proxy.password
    ? Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64") : null;

  function tunnel(options, callback, secure, direct) {
    const host = normalizeHost(options.hostname || options.host);
    if (shouldBypassProxy(host, noProxy)) return direct(options, callback);

    const authority = (isIP(host) === 6 ? "[" + host + "]" : host) + ":" + (options.port || (secure ? 443 : 80));
    const headers = { Host: authority, ...(credentials ? { "Proxy-Authorization": "Basic " + credentials } : {}) };
    const req = request({ hostname: normalizeHost(proxy.hostname), port: proxy.port, method: "CONNECT", path: authority, headers, agent: false });
    let socket;
    let done = false;
    const timer = setTimeout(() => finish(Object.assign(new Error("WebSocket proxy CONNECT timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    timer.unref();

    function finish(error, tunnelSocket) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        req.destroy();
        socket?.destroy();
      }
      callback(error, tunnelSocket);
    }

    req.once("error", (error) => finish(new Error("WebSocket proxy CONNECT failed (" + (error.code || error.name) + ")", { cause: error })));
    req.once("connect", (response, connection, head) => {
      socket = connection;
      if (done) {
        socket.destroy();
        return;
      }
      if (response.statusCode !== 200) {
        finish(new Error("WebSocket proxy CONNECT returned HTTP " + response.statusCode));
        return;
      }
      if (head.length) socket.unshift(head);
      if (!secure) {
        finish(null, socket);
        return;
      }
      socket = connectTls({
        socket,
        servername: options.servername || (isIP(host) ? undefined : host),
        host,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
      });
      const onError = (error) => finish(error);
      socket.once("error", onError);
      socket.once("secureConnect", () => {
        socket.off("error", onError);
        finish(null, socket);
      });
    });
    req.end();
  }

  // Node's request APIs require an agent matching their protocol. Both
  // agents use the same CONNECT implementation and target-specific TLS.
  class HttpConnectAgent extends http.Agent {
    createConnection(options, callback) {
      return tunnel(options, callback, false, super.createConnection.bind(this));
    }
  }
  class HttpsConnectAgent extends https.Agent {
    createConnection(options, callback) {
      return tunnel(options, callback, true, super.createConnection.bind(this));
    }
  }
  const agent = new HttpsConnectAgent();
  agent.httpAgent = new HttpConnectAgent();
  return agent;
}

export function installDaemonProxyTransport({ env = process.env, currentPlatform = platform(), log = console } = {}) {
  const { httpProxy, http, https, noProxy, unsupportedSocks, source } = resolveDaemonProxyConfig({ env, currentPlatform });
  if (!httpProxy) {
    if (unsupportedSocks) log.warn("[daemon] SOCKS-only proxy detected; daemon direct HTTP/WebSocket requires an HTTP CONNECT proxy (e.g. http://127.0.0.1:7890). Continuing direct.");
    return { active: false, httpProxy, wsAgent: null, source, close() {} };
  }
  const previous = getGlobalDispatcher();
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: http || https,
    httpsProxy: https || http,
    noProxy: noProxy.includes("*") ? "*" : [...noProxy, "[::1]", "localhost."].join(","),
  });
  const wsAgent = createHttpConnectWebSocketAgent(httpProxy, { noProxy });
  const plainAgent = http && http !== httpProxy ? createHttpConnectWebSocketAgent(http, { noProxy }) : wsAgent;
  if (plainAgent !== wsAgent) {
    wsAgent.httpAgent.destroy();
    wsAgent.httpAgent = plainAgent.httpAgent;
  }
  setGlobalDispatcher(dispatcher);
  log.log("[daemon] network proxy: " + maskProxyUrl(httpProxy) + " (" + source + ")");
  return {
    active: true, httpProxy, wsAgent, source,
    async close() {
      if (getGlobalDispatcher() === dispatcher) setGlobalDispatcher(previous);
      wsAgent.destroy();
      wsAgent.httpAgent.destroy();
      if (plainAgent !== wsAgent) plainAgent.destroy();
      await dispatcher.destroy();
    },
  };
}
