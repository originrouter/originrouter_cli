async function postHook($, payload) {
  const port = await $.env.get("ORIGINROUTER_CLAUDE_TURN_PORT");
  if (!port || !/^\d+$/.test(port)) return;
  await $.http.fetch("http://127.0.0.1:" + port + "/hook/event", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

async function report($, turnId, phase) {
  await postHook($, { hook_event_name: "OriginRouterTurn", turnId, phase });
}

async function reportState($, status, waitingFor) {
  await postHook($, {
    hook_event_name: "OriginRouterSessionState",
    status: String(status || ""),
    waitingFor: String(waitingFor || ""),
  });
}

export function register(on) {
  on("turn.start", async ($, event, next) => {
    if (!event.agentId) await report($, event.turnId, "start").catch(() => {});
    return next(event);
  });
  on("turn.complete", async ($, event, next) => {
    if (!event.agentId) await report($, event.turnId, event.reason).catch(() => {});
    return next(event);
  });
  on("session.state", async ($, event, next) => {
    await reportState($, event.status, event.waitingFor).catch(() => {});
    return next(event);
  });
}
