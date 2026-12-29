import type { HookEvent } from "@myagent/protocol-sdk";
import { runConfiguredCommand } from "../sandbox/configured-command.js";
import { engineSettings } from "./settings.js";

/**
 * 钩子（设置页「钩子」）：任务 / 工具前后执行用户配置的 shell 命令。
 * - 默认关闭；命令由用户显式配置，运行环境与任务命令一致（工作目录 + 环境变量白名单，不透传模型凭据）；
 * - 每条命令独立超时；失败不会让引擎崩溃：pre-* 返回 ok=false 由调用方决定阻断还是仅记录。
 */

export interface HookRunResult {
  ok: boolean;
  /** 合并后的输出尾部（供日志 / 任务错误信息使用） */
  output: string;
  /** 第一条失败的命令与原因 */
  failure?: { event: HookEvent; command: string; reason: string };
}

const MAX_OUTPUT_CHARS = 4000;

export async function runHooks(event: HookEvent, ctx: { taskId: string; cwd: string; toolName?: string; signal?: AbortSignal }): Promise<HookRunResult> {
  const { hooks, sandbox } = engineSettings.get();
  if (!hooks.enabled) return { ok: true, output: "" };
  const rules = hooks.events.filter((rule) => rule.event === event);
  if (rules.length === 0) return { ok: true, output: "" };

  const outputs: string[] = [];
  for (const rule of rules) {
    ctx.signal?.throwIfAborted();
    const res = await runConfiguredCommand(sandbox, ctx.cwd, rule.command, rule.timeoutMs, ctx.signal);
    if (res.output) outputs.push(`$ ${rule.command}\n${res.output}`);
    if (!res.ok) {
      const reason = res.reason ?? "未能执行钩子";
      console.error(`[Hooks] ${event} 钩子失败（任务 ${ctx.taskId}${ctx.toolName ? ` · ${ctx.toolName}` : ""}）: ${rule.command} → ${reason}`);
      return {
        ok: false,
        output: outputs.join("\n\n").slice(-MAX_OUTPUT_CHARS),
        failure: { event, command: rule.command, reason }
      };
    }
  }
  return { ok: true, output: outputs.join("\n\n").slice(-MAX_OUTPUT_CHARS) };
}
