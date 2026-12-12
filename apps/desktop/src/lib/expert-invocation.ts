import type { ExpertConfig } from "@myagent/protocol-sdk";
import { filterExperts } from "./expert-groups";

export interface ExpertTriggerMatch {
  trigger: "@" | "/";
  query: string;
  start: number;
  end: number;
}

/**
 * 检测光标前是否处于 @专家 或 /专家 召唤输入态。
 * 触发符必须位于行首或空白字符之后，避免邮箱地址或路径中的 @ / 误触发。
 */
export function detectExpertTrigger(text: string, caret: number): ExpertTriggerMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = before.match(/(?:^|[\s\n])([@/])([^\s@/\n]{0,40})$/);
  if (!match) return null;
  const trigger = match[1] as "@" | "/";
  const query = match[2] ?? "";
  const start = safeCaret - query.length - 1;
  return { trigger, query, start, end: safeCaret };
}

/** 选中召唤菜单项后移除输入框中的 @query / /query 触发片段，保持其余文本整洁。 */
export function stripExpertTrigger(text: string, match: Pick<ExpertTriggerMatch, "start" | "end">): { text: string; caret: number } {
  const left = text.slice(0, match.start);
  const right = text.slice(match.end);
  const joined = `${left}${right.replace(/^[ \t]+/, left.endsWith(" ") || left === "" ? "" : " ")}`;
  return { text: joined, caret: left.length };
}

/**
 * 兜底解析用户直接手打并发送的句首 `@专家名` 或 `/专家ID`（不依赖点选菜单）。
 * 仅在精确匹配已启用专家的 id 或 name 时生效，避免误伤普通文本。
 */
export function resolveInlineExpertSummon(
  text: string,
  experts: ExpertConfig[]
): { expert?: ExpertConfig; cleanedText: string } {
  const trimmed = text.trim();
  const match = trimmed.match(/^([@/])([^\s\n]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { cleanedText: text };
  const token = (match[2] ?? "").toLowerCase();
  const rest = (match[3] ?? "").trim();
  const expert = experts.find(
    (item) => item.id.toLowerCase() === token || item.name.toLowerCase() === token
  );
  if (!expert) return { cleanedText: text };
  return { expert, cleanedText: rest || trimmed };
}

/** 按输入关键词排序召唤候选，前缀匹配优先。 */
export function rankSummonExperts(experts: ExpertConfig[], query: string, limit = 8): ExpertConfig[] {
  const filtered = filterExperts(experts, query);
  const needle = query.trim().toLowerCase();
  if (!needle) return filtered.slice(0, limit);
  return [...filtered]
    .sort((a, b) => {
      const score = (e: ExpertConfig) => {
        const name = e.name.toLowerCase();
        const id = e.id.toLowerCase();
        if (name === needle || id === needle) return 4;
        if (name.startsWith(needle) || id.startsWith(needle)) return 3;
        if (name.includes(needle) || id.includes(needle)) return 2;
        return 1;
      };
      return score(b) - score(a) || a.name.localeCompare(b.name, "zh-CN");
    })
    .slice(0, limit);
}
