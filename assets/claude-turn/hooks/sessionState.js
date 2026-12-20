export function register(on) {
  on("session.state", async ($, event, next) => {
    try {
      const port = await $.env.get("ORIGINROUTER_CLAUDE_TURN_PORT");
      if (port && /^\d+$/.test(port)) {
        await $.http.fetch("http://127.0.0.1:" + port + "/hook/event", {
          method: "POST",
          body: JSON.stringify({
            hook_event_name: "OriginRouterSessionState",
            status: String(event.status || ""),
            waitingFor: String(event.waitingFor || ""),
          }),
        });
      }
    } catch {}
    return next(event);
  });
}
