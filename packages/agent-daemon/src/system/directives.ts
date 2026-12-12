import { engineSettings } from "./settings.js";

/**
 * 设置页「个性化」落到 prompt 的部分：
 * - 全局系统指令（所有任务 / 续跑 / 对话 / 群聊 / DAG 节点共用）；
 * - 输出详细度（精简 / 默认 / 详细）。
 * 返回空串表示没有额外指令，调用方按需拼接到 system 或 prompt 前。
 */
export function buildDirectives(): string {
  const { personalization } = engineSettings.get();
  const parts: string[] = [];
  const custom = personalization.customInstructions.trim();
  if (custom) parts.push(`【用户全局指令】\n${custom}`);
  if (personalization.tone === "friendly") {
    parts.push("【沟通风格】保持友好、协作与清晰的语气，适度说明思路与背景。");
  } else if (personalization.tone === "concise") {
    parts.push("【沟通风格】保持极简直接的工程风格，减少客套与铺垫，直奔结论与代码。");
  }
  if (personalization.outputVerbosity === "concise") {
    parts.push("【输出详细度】回答尽量精简：先给结论，只保留必要步骤与关键信息。");
  } else if (personalization.outputVerbosity === "detailed") {
    parts.push("【输出详细度】回答需要充分展开：给出推理依据、执行步骤、风险与注意事项。");
  }
  return parts.join("\n\n");
}
