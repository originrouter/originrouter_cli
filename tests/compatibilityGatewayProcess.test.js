import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCompatibilityRouteMap } from "../src/compatibility/routeMap.js";
import { CODEX_MAIN_ALIAS } from "../src/config/routes.js";
import { applyLaunchSessionModel, setSessionModel } from "../src/proxy/sessionModels.js";

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

const home = mkdtempSync(join(tmpdir(), "originrouter-gateway-process-"));
const fakeLiteLlm = join(home, "fake-litellm.mjs");
const configPath = join(home, "config.yaml");
const routeMapPath = join(home, "route-map.json");
writeFileSync(configPath, "model_list: []\n");
const litellm = (...models) => ({
  type: "proxy", engine: "litellm", litellmProvider: "openai",
  models: models.map(id => ({ id, enabled: true })),
});
const config = {
  providers: { starter: litellm("gpt-6.3-astra", "gpt-5.4-mini"), other: litellm("gpt-5.4") },
  routes: { codex: { main: { provider: "other", model: "gpt-5.4" } } },
};
const routeMap = buildCompatibilityRouteMap({ config });
routeMap.aliases["provider/claude"] = {
  provider: "provider", provider_family: "anthropic", litellm_provider: "anthropic",
  upstream_model: "claude", runtime: "codex",
};
writeFileSync(join(home, "config.json"), JSON.stringify(config));
writeFileSync(routeMapPath, JSON.stringify(routeMap));
const launchAlias = "starter/gpt-6.3-astra";
const newModel = { agent: "codex", provider: "other", model: "gpt-5.4" };
assert.equal(applyLaunchSessionModel(config, home, "provider-launch", {
  agent: "codex", launchProvider: "starter", launchAlias, provider: "starter", model: "gpt-6.3-astra",
}).applied, true);
setSessionModel(home, "ordinary", newModel);
setSessionModel(home, "legacy-launch", { ...newModel, launchProvider: "starter" });
writeFileSync(fakeLiteLlm, `#!/usr/bin/env node
import http from "node:http";
const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf("--port") + 1]);
const host = argv[argv.indexOf("--host") + 1];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/health/liveliness" ? "{\\"ok\\":true}" : (body.length ? body : "{}"));
  });
});
server.listen(port, host);
const close = () => server.close(() => process.exit(0));
process.on("SIGTERM", close);
process.on("SIGINT", close);
`);
chmodSync(fakeLiteLlm, 0o755);

const publicPort = await reservePort();
const gatewayProcess = fileURLToPath(new URL("../src/compatibility/gatewayProcess.js", import.meta.url));
const child = spawn(process.execPath, [
  gatewayProcess,
  "--litellm", fakeLiteLlm,
  "--config", configPath,
  "--route-map", routeMapPath,
  "--state-dir", home,
  "--port", String(publicPort),
  "--host", "127.0.0.1",
], { stdio: ["ignore", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

try {
  assert.equal(
    await waitFor(`http://127.0.0.1:${publicPort}/health/liveliness`),
    true,
    `gateway did not become healthy: ${stderr}`,
  );
  const response = await fetch(`http://127.0.0.1:${publicPort}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "provider/claude",
      tools: [{ type: "namespace", tools: [{ type: "function", name: "read" }] }],
      input: [],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-originrouter-compatibility-patches"), "1");
  const body = await response.json();
  assert.deepEqual(body.tools, [{ type: "function", name: "read" }]);

  const base = `http://127.0.0.1:${publicPort}`;
  const headers = session => ({
    authorization: `Bearer sk-orlocal-${session}`,
    "content-type": "application/json",
  });
  const catalog = async (session) => {
    const response = await fetch(`${base}/v1/codex-models`, { headers: headers(session) });
    assert.equal(response.status, 200);
    return (await response.json()).models;
  };
  // At startup and after a cross-provider change, Codex still asks about
  // the same literal slug. Its metadata follows the effective model.
  assert.ok((await catalog("provider-launch")).some(model => model.slug === launchAlias
    && model.supported_reasoning_levels.some(level => level.effort === "persistent")));
  setSessionModel(home, "provider-launch", newModel);
  const models = await catalog("provider-launch");
  assert.deepEqual(models.map(model => model.slug), [CODEX_MAIN_ALIAS, launchAlias]);
  assert.deepEqual(models[1].supported_reasoning_levels.map(level => level.effort), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual((await catalog("ordinary")).map(model => model.slug), [CODEX_MAIN_ALIAS]);
  assert.ok((await catalog("legacy-launch")).some(model => model.slug === launchAlias));

  const requestModel = async (session, model, path = "/v1/responses") => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: headers(session),
      body: JSON.stringify({ model, reasoning: { effort: "ultra" } }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const switched = { model: "other/gpt-5.4", reasoning: { effort: "xhigh" } };
  assert.deepEqual(await requestModel("provider-launch", launchAlias), switched);
  assert.deepEqual(await requestModel("provider-launch", launchAlias, "/v1/chat/completions"), switched);
  assert.deepEqual(await requestModel("legacy-launch", launchAlias), switched);
  assert.deepEqual(await requestModel("ordinary", launchAlias), { model: launchAlias, reasoning: { effort: "ultra" } });
  assert.deepEqual(await requestModel("provider-launch", "starter/gpt-5.4-mini"), {
    model: "starter/gpt-5.4-mini", reasoning: { effort: "ultra" },
  });
  assert.deepEqual(await requestModel("provider-launch", launchAlias, "/v1/messages"), {
    model: "other/gpt-5.4", reasoning: { effort: "ultra" },
  });
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
  rmSync(home, { recursive: true, force: true });
}

console.log("compatibilityGatewayProcess tests passed");
