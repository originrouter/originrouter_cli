export const deviceMaintenanceOperations = {
  "local_control.ports.list": { method: "GET", path: "/ports", response: "local_control.ports.result" },
  "local_control.ports.stop": { method: "POST", path: "/ports/stop", response: "local_control.ports.result" },
  "local_control.ports.forward.start": { method: "POST", path: "/ports/forward", response: "local_control.ports.result", loopbackOnly: true },
  "local_control.ports.forward.stop": { method: "DELETE", path: "/ports/forward", response: "local_control.ports.result", loopbackOnly: true },
  "local_control.agent_cli.status": { method: "GET", path: "/agent-cli/status", response: "local_control.agent_cli.result" },
  "local_control.agent_cli.check": { method: "POST", path: "/agent-cli/check", response: "local_control.agent_cli.result" },
  "local_control.agent_cli.update": { method: "POST", path: "/agent-cli/update", response: "local_control.agent_cli.result" },
  "local_control.doctor.run": { method: "POST", path: "/doctor/run", response: "local_control.doctor.result" },
  "local_control.keep_awake.get": { method: "GET", path: "/agent/keep-awake", response: "local_control.keep_awake.result" },
  "local_control.keep_awake.set": { method: "PUT", path: "/agent/keep-awake", response: "local_control.keep_awake.result" },
};

export const deviceMaintenanceTypes = [...new Set(
  Object.entries(deviceMaintenanceOperations).flatMap(([type, { response }]) => [type, response]),
)];

export function createDeviceMaintenance({ agentCli, keepAwake, ports, stateDir }) {
  return async (type, body) => {
    switch (type) {
      case "local_control.ports.list": return ports.list(body);
      case "local_control.ports.stop": return ports.stop(body);
      case "local_control.ports.forward.start": return ports.forward(body);
      case "local_control.ports.forward.stop": return ports.disconnect(body);
      case "local_control.agent_cli.status": return agentCli.inspectAgentClis();
      case "local_control.agent_cli.check": return agentCli.inspectAgentClis({ forceRefresh: true });
      case "local_control.agent_cli.update": return agentCli.updateAgentCli(body.agent, { force: body.force === true });
      case "local_control.doctor.run": {
        const { runDoctorChecks } = await import("../commands/doctor.js");
        return runDoctorChecks({ stateDir });
      }
      case "local_control.keep_awake.get": return keepAwake.get();
      case "local_control.keep_awake.set": return keepAwake.set(body.mode);
      default: throw Object.assign(new Error("Unsupported device maintenance operation"), { code: "unsupported", statusCode: 404 });
    }
  };
}
