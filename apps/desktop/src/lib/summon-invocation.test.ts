import { describe, expect, it } from "vitest";
import type { BotInfo, LocalSkillView } from "@myagent/protocol-sdk";
import {
  detectSummonTrigger,
  rankSummonBots,
  rankSummonSkills,
  resolveInlineSummons,
  stripSummonTrigger
} from "./summon-invocation";

const BOTS: BotInfo[] = [
  {
    id: "bot_frontend",
    name: "前端小助手",
    avatar: "bot",
    expertId: "expert-frontend-engineer",
    persona: "负责 React 组件与视觉打磨",
    preferredModelId: null,
    directory: "/tmp/bot_frontend",
    projectPath: null,
    enabled: true,
    approvalMode: "policy",
    createdBy: "user",
    createdAt: 1,
    updatedAt: 1
  },
  {
    id: "bot_paused",
    name: "暂停机器人",
    avatar: "bot",
    expertId: "expert-fullstack-coder",
    persona: "已停用",
    preferredModelId: null,
    directory: "/tmp/bot_paused",
    projectPath: null,
    enabled: false,
    approvalMode: "policy",
    createdBy: "user",
    createdAt: 1,
    updatedAt: 1
  },
  {
    id: "bot_qa",
    name: "测试官",
    avatar: "bot",
    expertId: "expert-test-verifier",
    persona: "专注端到端回归测试",
    preferredModelId: null,
    directory: "/tmp/bot_qa",
    projectPath: null,
    enabled: true,
    approvalMode: "policy",
    createdBy: "user",
    createdAt: 1,
    updatedAt: 1
  }
];

const SKILLS: LocalSkillView[] = [
  {
    id: "user-agents:frontend-design",
    name: "frontend-design",
    description: "Distinctive UI and typography guidance",
    source: "user-agents",
    sourceLabel: "Agents",
    scope: "user",
    filePath: "/home/.agents/skills/frontend-design/SKILL.md",
    rootDir: "/home/.agents/skills/frontend-design"
  },
  {
    id: "user-claude:icon-design",
    name: "icon-design",
    description: "Select Lucide or Phosphor icons semantically",
    source: "user-claude",
    sourceLabel: "Claude",
    scope: "user",
    filePath: "/home/.claude/skills/icon-design/SKILL.md",
    rootDir: "/home/.claude/skills/icon-design"
  }
];

describe("summon-invocation（/ 召唤 skill，@ 召唤 bot）", () => {
  it("检测句首与空格后的 /（Skill）和 @（Bot）触发符，忽略邮箱和路径", () => {
    expect(detectSummonTrigger("/front", 6)).toEqual({ trigger: "/", query: "front", start: 0, end: 6 });
    expect(detectSummonTrigger("请帮我 @前端", 7)).toEqual({ trigger: "@", query: "前端", start: 4, end: 7 });
    expect(detectSummonTrigger("foo@bar.com", 11)).toBeNull();
    expect(detectSummonTrigger("apps/desktop/src", 16)).toBeNull();
  });

  it("选中候选项后干净移除触发片段并保留其余输入", () => {
    const skillMatch = detectSummonTrigger("帮我用 /front 重构", 10)!;
    expect(stripSummonTrigger("帮我用 /front 重构", skillMatch)).toEqual({ text: "帮我用 重构", caret: 4 });

    const botMatch = detectSummonTrigger("@前端 检查样式", 3)!;
    expect(stripSummonTrigger("@前端 检查样式", botMatch)).toEqual({ text: "检查样式", caret: 0 });
  });

  it("按关键词排序本机 Skill 与已启用 Bot（排除暂停 Bot）", () => {
    expect(rankSummonSkills(SKILLS, "icon").map((s) => s.name)).toEqual(["icon-design"]);
    expect(rankSummonSkills(SKILLS, "design").map((s) => s.name)).toEqual(["frontend-design", "icon-design"]);
    expect(rankSummonBots(BOTS, "").map((b) => b.id)).toEqual(["bot_frontend", "bot_qa"]);
    expect(rankSummonBots(BOTS, "测试").map((b) => b.id)).toEqual(["bot_qa"]);
  });

  it("兜底解析句首手打的 @Bot 和多个 /Skill 组合，未命中时原样保留", () => {
    const combo = resolveInlineSummons("@前端小助手 /frontend-design /icon-design 优化导航栏", {
      bots: BOTS,
      skills: SKILLS
    });
    expect(combo.bot?.id).toBe("bot_frontend");
    expect(combo.skills.map((s) => s.name)).toEqual(["frontend-design", "icon-design"]);
    expect(combo.cleanedText).toBe("优化导航栏");

    const skillFirst = resolveInlineSummons("/icon-design @测试官 检查图标一致性", {
      bots: BOTS,
      skills: SKILLS
    });
    expect(skillFirst.bot?.id).toBe("bot_qa");
    expect(skillFirst.skills.map((s) => s.name)).toEqual(["icon-design"]);
    expect(skillFirst.cleanedText).toBe("检查图标一致性");

    const miss = resolveInlineSummons("/unknown-skill @不存在的Bot 普通消息", {
      bots: BOTS,
      skills: SKILLS
    });
    expect(miss.bot).toBeUndefined();
    expect(miss.skills).toEqual([]);
    expect(miss.cleanedText).toBe("/unknown-skill @不存在的Bot 普通消息");
  });
});
