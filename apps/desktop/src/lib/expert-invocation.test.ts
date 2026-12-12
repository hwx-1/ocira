import { describe, expect, it } from "vitest";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import {
  detectExpertTrigger,
  rankSummonExperts,
  resolveInlineExpertSummon,
  stripExpertTrigger
} from "./expert-invocation";

const EXPERTS: ExpertConfig[] = [
  {
    id: "expert-frontend-engineer",
    name: "前端工程师",
    description: "负责 React、CSS 与前端性能优化",
    domain: "engineering",
    skills: ["React", "CSS", "性能"],
    routingTriggers: ["React", "CSS", "性能"],
    capabilities: ["read", "code"],
    allowedTools: ["fs.readFile", "fs.searchCode", "fs.listRoots", "fs.writeFile"],
    verification: [],
    modelPreference: { tier: "coding", temperature: 0.2 },
    invocationMode: "manual",
    systemPrompt: "你是前端工程师。",
    builtIn: true,
    source: "builtin",
    enabled: true,
    disabledBy: [],
    readOnly: false,
    modified: false,
    version: undefined,
    filePath: undefined,
    pluginId: undefined,
    updatedAt: undefined
  },
  {
    id: "expert-security-auditor",
    name: "安全审计专家",
    description: "识别权限绕过、注入与密钥泄漏风险",
    domain: "engineering",
    skills: ["安全", "审计"],
    routingTriggers: ["安全", "审计"],
    capabilities: ["read"],
    allowedTools: ["fs.readFile", "fs.searchCode", "fs.listRoots"],
    verification: [],
    modelPreference: { tier: "reasoning", temperature: 0.1 },
    invocationMode: "manual",
    systemPrompt: "你是安全审计专家。",
    builtIn: true,
    source: "builtin",
    enabled: true,
    disabledBy: [],
    readOnly: false,
    modified: false,
    version: undefined,
    filePath: undefined,
    pluginId: undefined,
    updatedAt: undefined
  }
];

describe("expert-invocation", () => {
  it("检测句首与空格后的 @ 与 / 召唤触发符，忽略邮箱和路径", () => {
    expect(detectExpertTrigger("@前端", 3)).toEqual({ trigger: "@", query: "前端", start: 0, end: 3 });
    expect(detectExpertTrigger("帮我看看 /sec", 9)).toEqual({ trigger: "/", query: "sec", start: 5, end: 9 });
    expect(detectExpertTrigger("foo@bar.com", 11)).toBeNull();
    expect(detectExpertTrigger("apps/desktop", 12)).toBeNull();
  });

  it("选中专家后干净移除触发片段并保留其余输入", () => {
    const match = detectExpertTrigger("帮我看看 @前端", 8)!;
    expect(stripExpertTrigger("帮我看看 @前端", match)).toEqual({ text: "帮我看看 ", caret: 5 });

    const head = detectExpertTrigger("/sec 检查登录", 4)!;
    expect(stripExpertTrigger("/sec 检查登录", head)).toEqual({ text: "检查登录", caret: 0 });
  });

  it("兜底解析句首手打的 @专家名 或 /专家ID", () => {
    const byName = resolveInlineExpertSummon("@前端工程师 优化首屏加载", EXPERTS);
    expect(byName.expert?.id).toBe("expert-frontend-engineer");
    expect(byName.cleanedText).toBe("优化首屏加载");

    const byId = resolveInlineExpertSummon("/expert-security-auditor 审阅鉴权逻辑", EXPERTS);
    expect(byId.expert?.id).toBe("expert-security-auditor");
    expect(byId.cleanedText).toBe("审阅鉴权逻辑");

    const miss = resolveInlineExpertSummon("@不存在的专家 帮我看看", EXPERTS);
    expect(miss.expert).toBeUndefined();
    expect(miss.cleanedText).toBe("@不存在的专家 帮我看看");
  });

  it("按关键词筛选并优先展示前缀匹配的专家", () => {
    expect(rankSummonExperts(EXPERTS, "安全").map((e) => e.id)).toEqual(["expert-security-auditor"]);
    expect(rankSummonExperts(EXPERTS, "react").map((e) => e.id)).toEqual(["expert-frontend-engineer"]);
  });
});
