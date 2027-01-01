import { DEFAULT_BOT_AVATAR, readBotAvatarId, type BotAutomation, type BotPackageBundle } from "@myagent/protocol-sdk";
import type { BotRow } from "../../db/sqlite.js";
import { BOT_FILE_MAX_BYTES, safeSkillId, readBotMetadata, readBotFile } from "./files.js";
import { listBotSkills } from "./skills.js";

/** 打包可安全分享的 Bot 配置包：严格剔除私人 MEMORY、密钥与本机路径。 */
export function buildBotPackageBundle(
  bot: BotRow,
  automations: BotAutomation[]
): BotPackageBundle {
  const soul = readBotFile(bot, "SOUL.md").content;
  const meta = readBotMetadata(bot);
  const skills = listBotSkills(bot).map((skill) => ({
    id: skill.id,
    content: skill.content
  }));
  return {
    version: 1,
    exportedAt: Date.now(),
    name: bot.name,
    avatar: bot.avatar,
    accentColor: meta?.accentColor ?? null,
    expertId: bot.expert_id,
    persona: bot.persona,
    approvalMode: bot.approval_mode === "policy" ? "policy" : "manual",
    soul,
    skills,
    automations: automations.map((item) => ({
      name: item.name,
      prompt: item.prompt,
      triggerType: item.triggerType,
      isolation: item.isolation,
      schedule: item.schedule,
      timezone: item.timezone,
      webhookFilter: item.webhookFilter,
      requireSignature: item.requireSignature
    }))
  };
}

/** 校验并归一化外部导入的 BotPackageBundle。 */
export function parseBotPackageBundle(raw: unknown): BotPackageBundle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("配置包格式无效：必须是 JSON 对象");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error(`不支持的配置包版本：${String(obj.version ?? "未知")}`);
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) throw new Error("配置包缺少有效的 Bot 名称");
  const soul = typeof obj.soul === "string" ? obj.soul : "";
  if (Buffer.byteLength(soul, "utf8") > BOT_FILE_MAX_BYTES) throw new Error("配置包中的 SOUL.md 超过 64 KiB");

  const skills: BotPackageBundle["skills"] = [];
  if (Array.isArray(obj.skills)) {
    for (const item of obj.skills.slice(0, 32)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? safeSkillId(rec.id) : "";
      const content = typeof rec.content === "string" ? rec.content : "";
      if (!id || !content.trim()) continue;
      if (Buffer.byteLength(content, "utf8") > BOT_FILE_MAX_BYTES) throw new Error(`技能 ${id} 超过 64 KiB`);
      skills.push({ id, content });
    }
  }

  const automations: BotPackageBundle["automations"] = [];
  if (Array.isArray(obj.automations)) {
    for (const item of obj.automations.slice(0, 20)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const autoName = typeof rec.name === "string" ? rec.name.trim() : "";
      const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
      if (!autoName || !prompt) continue;
      const triggerType =
        rec.triggerType === "schedule" || rec.triggerType === "webhook" ? rec.triggerType : "manual";
      const webhookFilter =
        rec.webhookFilter && typeof rec.webhookFilter === "object" && !Array.isArray(rec.webhookFilter)
          ? (rec.webhookFilter as BotPackageBundle["automations"][number]["webhookFilter"])
          : {};
      automations.push({
        name: autoName.slice(0, 80),
        prompt: prompt.slice(0, 20_000),
        triggerType,
        isolation: rec.isolation === "worktree" ? "worktree" : "local",
        schedule: typeof rec.schedule === "string" ? rec.schedule : null,
        timezone: typeof rec.timezone === "string" && rec.timezone.trim() ? rec.timezone.trim() : "Asia/Shanghai",
        webhookFilter,
        requireSignature: rec.requireSignature !== false
      });
    }
  }

  return {
    version: 1,
    exportedAt: typeof obj.exportedAt === "number" ? obj.exportedAt : Date.now(),
    name: name.slice(0, 40),
    avatar: readBotAvatarId(obj.avatar) ?? DEFAULT_BOT_AVATAR,
    accentColor: typeof obj.accentColor === "string" ? obj.accentColor.slice(0, 24) : null,
    expertId: typeof obj.expertId === "string" ? obj.expertId.trim() : "",
    persona: typeof obj.persona === "string" ? obj.persona.slice(0, 2000) : "",
    approvalMode: obj.approvalMode === "policy" ? "policy" : "manual",
    soul,
    skills,
    automations
  };
}
