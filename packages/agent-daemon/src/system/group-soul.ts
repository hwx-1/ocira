/**
 * 群级共享宪章（GROUP_SOUL.md）：
 * 对标并超越 Orca 社区的 Group SOULs 方案——在群聊维度维护一份团队公共规范
 * （编码约定、分支/测试要求、发布红线），由守护进程统一注入该群所有 Bot 的讨论与执行上下文，
 * 避免在多个 Bot 的独立 SOUL.md 中反复复制而导致配置漂移。
 */
import { assertNoSecretInMemory } from "../memory/privacy.js";

export const GROUP_SOUL_MAX_BYTES = 24 * 1024;
const GROUP_SOUL_PROMPT_MAX_CHARS = 4_000;

export function normalizeGroupSoul(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (Buffer.byteLength(normalized, "utf8") > GROUP_SOUL_MAX_BYTES) {
    throw new Error(`群规范（GROUP_SOUL.md）不能超过 ${Math.floor(GROUP_SOUL_MAX_BYTES / 1024)} KiB`);
  }
  if (normalized) {
    assertNoSecretInMemory(normalized);
  }
  return normalized;
}

/** 格式化为受预算控制的只读系统约束片段，注入群聊讨论与群工作树任务。 */
export function formatGroupSoulPrompt(groupSoul: string | null | undefined): string {
  const text = (groupSoul ?? "").trim();
  if (!text) return "";
  const clipped =
    text.length > GROUP_SOUL_PROMPT_MAX_CHARS
      ? `${text.slice(0, GROUP_SOUL_PROMPT_MAX_CHARS)}\n…（群规范过长，已按预算截断）`
      : text;
  return [
    "【群级共享规范（GROUP_SOUL.md）】",
    "以下规范由群主制定，适用于本群全部成员的讨论、代码改动与验收；若与个人风格冲突，以本规范及本轮明确任务要求为准：",
    clipped
  ].join("\n");
}
