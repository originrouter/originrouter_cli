import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { estimateTokens, redactText, secretValues } from "../context/tokenEstimator.js";

function collectSecrets(config) {
  const secrets = secretValues(config, secretValues(process.env));
  for (const record of [config.env, config.headers, config.http_headers]) {
    for (const value of Object.values(record || {})) {
      if (typeof value === "string" && value.length >= 4) secrets.add(value);
    }
  }
  return secrets;
}

function classifyProbeError(error, expired, stderrTail) {
  if (expired) return "timeout";
  const code = String(error?.code || "");
  const message = `${error?.message || ""} ${stderrTail || ""}`;
  if (code === "ENOENT" || code === "EACCES" || /not found|spawn\s+/i.test(message)) {
    return "spawn_failed";
  }
  if (/\b(401|403|unauthorized|forbidden|invalid.?token|auth)/i.test(message)) {
    return "auth_failed";
  }
  return "handshake_failed";
}

export async function probeMcp(config, { cwd, timeoutMs = 8000 } = {}) {
  const clock = performance.now();
  let transport;
  let timer;
  let expired = false;
  let stderrBuffer = "";
  const client = new Client({ name: "originrouter-extensions", version: "1.0.0" });
  const secrets = collectSecrets(config);
  try {
    const url = config.url || config.httpUrl;
    if (url) {
      const headers = new Headers(config.headers || config.http_headers || {});
      for (const [header, variable] of Object.entries(config.env_http_headers || {})) {
        if (process.env[variable]) headers.set(header, process.env[variable]);
      }
      const bearer = process.env[config.bearer_token_env_var];
      if (bearer) headers.set("authorization", `Bearer ${bearer}`);
      const override = { requestInit: { headers, redirect: "error" } };
      transport = config.type === "sse" ? new SSEClientTransport(new URL(url), override)
        : new StreamableHTTPClientTransport(new URL(url), override);
    } else {
      transport = new StdioClientTransport({
        command: config.command, args: config.args || [], cwd: config.cwd || cwd,
        env: config.env || {}, stderr: "pipe",
      });
      transport.stderr?.on("data", (chunk) => {
        stderrBuffer += chunk.toString("utf8");
        if (stderrBuffer.length > 8192) {
          stderrBuffer = stderrBuffer.slice(-8192);
        }
      });
    }
    const response = await Promise.race([
      (async () => {
        await client.connect(transport);
        if (!client.getServerCapabilities()?.tools) return { tools: [] };
        return client.listTools(undefined, { timeout: timeoutMs });
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error("probe_timeout")); }, timeoutMs);
      }),
    ]);
    const tools = response.tools.slice(0, 256);
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - clock),
      toolCount: response.tools.length,
      tools: tools.map((tool) => ({
        name: redactText(tool.name, secrets).slice(0, 191),
        description: redactText(tool.description, secrets).slice(0, 400),
      })),
      estimatedTokens: estimateTokens(response.tools),
      error: null,
      errorCode: null,
      errorDetail: null,
      stderrTail: null,
    };
  } catch (error) {
    const rawTail = stderrBuffer.trim().slice(-2000);
    const stderrTail = rawTail ? redactText(rawTail, secrets) : null;
    const errorCode = classifyProbeError(error, expired, rawTail);
    const rawDetail = error instanceof Error ? error.message : String(error || "");
    const errorDetail = rawDetail ? redactText(rawDetail, secrets).slice(0, 800) : null;
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - clock),
      toolCount: 0,
      tools: [],
      estimatedTokens: 0,
      error: expired ? "probe_timeout" : "mcp_unreachable",
      errorCode,
      errorDetail,
      stderrTail,
    };
  } finally {
    clearTimeout(timer);
    // Closing the SDK transport terminates stdio, including an unresponsive child.
    if (expired && transport instanceof StdioClientTransport && transport.pid) {
      try { process.kill(transport.pid, "SIGKILL"); } catch {}
    }
    await transport?.close().catch(() => {});
  }
}
