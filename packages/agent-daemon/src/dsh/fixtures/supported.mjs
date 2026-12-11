export const inject = ["tools", "config", "events", "effect"];

export function apply(ctx) {
  let disposed = false;
  ctx.config.set("fixture", { enabled: true });
  ctx.on("demo.event", (payload) => {
    ctx.config.set("lastEvent", payload);
  });
  ctx.effect(() => {
    disposed = true;
  });
  ctx.tools.register({
    name: "dsh_echo",
    description: "DSH fixture echo",
    inputSchema: { type: "object" },
    execute: async (args) => ({ echo: args?.text, configured: ctx.config.get("fixture"), disposed })
  });
}
