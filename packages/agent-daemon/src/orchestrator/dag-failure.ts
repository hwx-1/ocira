import { BUILTIN_SYSTEM_TOOL_NAMES, type DagFailure } from "@myagent/protocol-sdk";

import type { RuntimeDagNode } from "./workflow/contracts.js";
import { describeNodeOutputProblem, type NodeOutputProblem } from "./output-guards.js";
import { verificationProblems } from "./verification-evidence.js";
import { operationProblems } from "./operation-evidence.js";

/** The node, diagnostic and final answer have already been published. The
 * scheduler must persist failure, without reporting an engine crash too. */
export class ReportedNodeFailure extends Error {
  constructor(message: string, readonly failure: DagFailure) {
    super(message);
  }
}

const publicFailures = new Set([
  ...Object.values(operationProblems),
  ...Object.values(verificationProblems),
  "上轮操作结果不明，尚未核实，未重复执行",
  ...(["empty", "intro-only", "step-limit", "length", "content-filter", "interrupted"] as NodeOutputProblem[])
    .map(describeNodeOutputProblem),
  "仍有未成功完成的下发任务", "任务已取消", "验证命令失败"
]);

// Return fixed descriptions so that structured failures never echo upstream payloads.
export function summarizeDagError(err: unknown): string {
  const text = String(err).slice(0, 8000);
  const message = err instanceof Error ? err.message : text;
  if (publicFailures.has(message) || /^命令执行失败（退出码 -?\d{1,5}）$/u.test(message)) return message;
  if (/\b404\b|\bENOENT\b/.test(text)) return "未找到请求的地址或文件，请核对路径与配置";
  if (/NoSuchToolError|unavailable tool/i.test(text)) {
    const requested = /unavailable tool ['"]([^'"]+)['"]/i.exec(text)?.[1];
    const known = BUILTIN_SYSTEM_TOOL_NAMES.some(name => name === requested || name.replaceAll(".", "_") === requested);
    return known ? `模型调用了本步骤未注册的工具：${requested}` : "模型调用了本步骤未注册的工具";
  }
  if (/InvalidToolArgumentsError|invalid tool arguments/i.test(text)) return "模型提供的工具参数无效";
  if (/Corrupted thought signature|拒绝了工具调用的思考签名/i.test(text)) return "模型网关拒绝了工具调用的思考签名";
  if (/没有观察到通过/.test(text)) return "验证步骤未确认通过，请查看本步的命令或源码读取记录";
  if (/验证未通过/.test(text)) return operationProblems.failed;
  if (/缺少独立的验证结果标记/.test(text)) return "已有执行记录，尚未确认是否满足全部验收条件";
  if (/写入后的验证命令/.test(text)) return "文件已更新，仍需针对最新内容重新检查";
  if (/未取得范围内的成功写入回执/.test(text)) return "未在约定路径完成写入，请核对目标文件和权限";
  if (/\b(?:401|403)\b|unauthorized|forbidden/i.test(text)) return "请求未获授权，请检查模型凭据或权限";
  if (/429|rate.?limit|quota/i.test(text)) return "模型服务限流或配额不足";
  if (/timeout|timed out|超时/i.test(text)) return "请求超时";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network error/i.test(text)) return "无法连接到服务端点";
  if (/项目初始化脚本失败/.test(text)) return "项目初始化脚本失败";
  if (/pre-task 钩子失败/.test(text)) return "执行前钩子失败";
  if (/计划已被驳回/.test(text)) return "执行计划已被驳回";
  if (/ZodError|NoObjectGeneratedError/.test(text)) return "模型输出不符合预期格式";
  if (/没有可用模型|未配置模型/.test(text)) return "没有可用的模型配置";
  return "步骤执行发生异常，详细错误未公开";
}

export function nodeFailure(node: RuntimeDagNode): DagFailure {
  return {
    nodeId: node.id,
    stage: node.recoveryStage ?? (node.isVerificationStep ? "verification" : "execution"),
    summary: node.skippedByUser ? "已按你的设置跳过这一步，未执行" :
      node.skipped ? "前置依赖未完成，此步骤未执行" : summarizeDagError(node.error)
  };
}

export function unresolvedNodes(nodes: ReadonlyMap<string, RuntimeDagNode>) {
  return [...nodes.values()].filter(node => node.status === "failed" &&
    !(node.recoveredBy && nodes.get(node.recoveredBy)?.status === "completed"));
}
