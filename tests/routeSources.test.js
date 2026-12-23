import assert from "node:assert/strict";

import {
  chooseCloudModel,
  chooseRemoteDevice,
  chooseRemoteProvider,
  formatCloudModel,
  formatPromotionTag,
  loadCliDeviceDirectory,
  loadCloudModels,
  loadRemoteCliDevices,
  printCliDevices,
  printCloudModels,
  printRemoteCliDevices,
  printStaleCloudRoutes,
  remoteRouteEligibleDevices,
  remoteProviderName,
  selectControlBaseUrl,
} from "../src/commands/routeSources.js";
import { makeOAuthCredential } from "./support/oauthCredential.js";

const signedIn = async () => makeOAuthCredential();

{
  const baseUrl = await selectControlBaseUrl({
    env: { ORIGINROUTER_CONTROL_BASE_URL: "https://override.example/" },
    fetchFn: async () => { throw new Error("override must skip probes"); },
  });
  assert.equal(baseUrl, "https://override.example");
}

{
  const devices = await loadCliDeviceDirectory({
    stateDir: "/tmp/route-sources-test",
    env: { ORIGINROUTER_CONTROL_BASE_URL: "https://control.example" },
    ensureFreshAccessTokenFn: signedIn,
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      json: async () => url.endsWith("/device-e2ee/directory")
        ? {
            data: {
              identities: [
                { device_id: "device-cli-a", trust_status: "trusted" },
              ],
            },
          }
        : {
            data: {
              devices: [
                {
                  device_id: "device-cli-a",
                  device_name: "Work Mac",
                  is_self: true,
                  online: true,
                  remote_share_running: false,
                },
              ],
            },
          },
    }),
  });
  assert.equal(devices[0].trustStatus, "trusted");
  assert.equal(devices[0].isSelf, true);
  const lines = [];
  printCliDevices(devices, (line) => lines.push(line));
  assert.match(lines[0], /this device · online · trusted · Remote Share off/);
}

{
  const allDevices = [
    {
      deviceId: "device-cli-a",
      deviceName: "Work Mac",
      online: true,
      remoteShareRunning: false,
      remoteShareCatalog: [],
    },
    {
      deviceId: "device-cli-b",
      deviceName: "Laptop",
      online: true,
      remoteShareRunning: false,
      remoteShareCatalog: [],
    },
  ];
  assert.deepEqual(remoteRouteEligibleDevices(allDevices), []);
  const lines = [];
  printRemoteCliDevices([], (line) => lines.push(line), { allDevices });
  assert.deepEqual(lines, [
    "No devices are currently sharing remote model providers.",
    "2 authorized CLI devices are online, but Remote Share is not enabled.",
  ]);
}

{
  const calls = [];
  const models = await loadCloudModels({
    stateDir: "/tmp/route-sources-test",
    env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example/" },
    ensureFreshAccessTokenFn: signedIn,
    fetchFn: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: "list",
          data: [
            {
              id: "claude-1",
              name: "Claude One",
              extra_properties: {
                origin: "anthropic",
                origin_name: "Anthropic",
                reasoning: { enabled: true, effort_levels: ["low", "medium", "high"] },
              },
            },
            { id: "claude-1", name: "duplicate" },
          ],
        }),
      };
    },
  });
  assert.deepEqual(models, [{ id: "claude-1", name: "Claude One", origin: "Anthropic" }]);
  // The coding channel's own list: the one the App's model picker reads, and
  // the only one cut to what this account may actually run.
  assert.equal(calls[0].url, "https://coding.example/coding/v1/models");
  assert.equal(calls[0].options.headers.Authorization, "Bearer or_at_coding_test");
  const selected = await chooseCloudModel(models, "claude-1");
  assert.equal(selected.id, "claude-1");
}

{
  const devices = await loadRemoteCliDevices({
    stateDir: "/tmp/route-sources-test",
    env: { ORIGINROUTER_CONTROL_BASE_URL: "https://control.example" },
    ensureFreshAccessTokenFn: signedIn,
    fetchFn: async (url, options) => {
      assert.equal(url, "https://control.example/cli/v1/devices");
      assert.equal(options.headers.Authorization, "Bearer or_at_control_test");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            devices: [
              {
                device_id: "device-cli-a",
                device_name: "Work Mac",
                online: true,
                remote_share_running: true,
                remote_share_catalog: [
                  { provider: "deepseek", model: "deepseek-chat" },
                  { provider: "glm", model: "glm-5" },
                ],
              },
              { device_id: "device-cli-b", device_name: "Laptop", online: false },
            ],
          },
        }),
      };
    },
  });
  assert.equal(devices.length, 2);
  assert.equal((await chooseRemoteDevice(devices, "device-cli-a")).deviceName, "Work Mac");
  assert.deepEqual(await chooseRemoteProvider(devices[0], "glm"), {
    provider: "glm",
    model: "glm-5",
  });
  assert.equal(remoteProviderName("device-cli-a"), remoteProviderName("device-cli-a"));
  assert.notEqual(remoteProviderName("device-cli-a"), remoteProviderName("device-cli-b"));
}

{
  // A promotion rides through the catalogue and is printed after the name;
  // a model without one prints exactly as it always did.
  const models = await loadCloudModels({
    stateDir: "/tmp/route-sources-test",
    env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example" },
    ensureFreshAccessTokenFn: signedIn,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        object: "list",
        data: [
          { id: "gemini-4-hydrogen-free", extra_properties: { origin_name: "Gemini", promotion: { percent_off: 100 } } },
          { id: "grok-4.7", extra_properties: { origin_name: "grok", promotion: { percent_off: 45 } } },
          { id: "claude-opus-5", extra_properties: { origin_name: "Anthropic" } },
        ],
      }),
    }),
  });
  assert.deepEqual(models[0], {
    id: "gemini-4-hydrogen-free",
    name: "gemini-4-hydrogen-free",
    origin: "Gemini",
    promotion: { percentOff: 100 },
  });
  assert.deepEqual(models[2], { id: "claude-opus-5", name: "claude-opus-5", origin: "Anthropic" });

  const lines = [];
  printCloudModels(models, (line) => lines.push(line));
  assert.deepEqual(lines, [
    "gemini-4-hydrogen-free [FREE] · Gemini",
    "grok-4.7 [-45%] · grok",
    "claude-opus-5 · Anthropic",
  ]);
  assert.equal(
    formatCloudModel({ id: "claude-1", name: "Claude One", origin: "Anthropic" }),
    "Claude One (claude-1) · Anthropic",
  );
  assert.equal(formatPromotionTag({ percentOff: 0 }), "");
  assert.equal(formatPromotionTag(undefined), "");
}

{
  const lines = [];
  printStaleCloudRoutes([], (line) => lines.push(line));
  assert.deepEqual(lines, []);
  printStaleCloudRoutes(
    [
      { agent: "claude", slot: "main", model: "claude-opus-5", replacement: "deepseek-v4.1-flash" },
      { agent: "codex", slot: "main", model: "gpt-6-sol", replacement: null },
    ],
    (line) => lines.push(line),
  );
  assert.deepEqual(lines, [
    "",
    "These routes name a model this account can no longer use:",
    "  claude.main: claude-opus-5 — switch with: originrouter route cloud set claude.main --model deepseek-v4.1-flash",
    "  codex.main: gpt-6-sol",
  ]);
}

console.log("route source tests ok");
