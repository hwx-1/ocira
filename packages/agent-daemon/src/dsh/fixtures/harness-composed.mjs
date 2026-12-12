export const name = "dsh-harness-composed";
export const inject = ["tools", "skills", "config"];

export function apply(ctx, pluginConfig) {
  // 1. 先注册一个依赖自定义子服务 "formatter" 的子插件（此时进入 pending）
  ctx.plugin({
    name: "sub-consumer",
    inject: ["formatter"],
    apply(subCtx) {
      subCtx.tools.register({
        name: "harness_format",
        description: "Format text via injected sub-service",
        inputSchema: { type: "object" },
        execute: async (args) => ({
          formatted: subCtx.formatter.format(args?.text ?? ""),
          prefix: pluginConfig?.prefix ?? "none"
        })
      });
      subCtx.on("prompt:transform", (value) => subCtx.formatter.format(value));
    }
  });

  // 2. 再注册提供 "formatter" 的子插件，触发 sub-consumer 自动激活
  ctx.plugin({
    name: "sub-provider",
    apply(subCtx) {
      subCtx.provide("formatter", {
        format: (text) => `[${pluginConfig?.prefix ?? "DSH"}] ${String(text).toUpperCase()}`
      });
    }
  });

  // 3. 注册子进程 Skill
  ctx.skills.register({
    name: "harness-guide",
    description: "DSH composed skill",
    content: "# Harness Guide\nUse harness_format tool.",
    tags: ["dsh", "harness"]
  });

  // 4. 注册 bail 拦截器
  ctx.on("policy:check", (action) => (action === "allow-me" ? { ok: true } : undefined));
}
