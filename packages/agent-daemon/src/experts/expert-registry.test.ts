import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExpertConfigSchema } from "@myagent/protocol-sdk";
import { ExpertRegistry } from "./registry-store.js";
import { rankExperts } from "./router.js";

let tempHome: string;
let registry: ExpertRegistry;

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-experts-"));
  registry = new ExpertRegistry({
    expertsDir: path.join(tempHome, "experts"),
    stateFile: path.join(tempHome, "expert-state.json"),
    watch: false
  });
});

afterEach(() => {
  registry.close();
  fs.rmSync(tempHome, { recursive: true, force: true });
});

function writeExpert(fileName: string, content: string) {
  fs.writeFileSync(path.join(tempHome, "experts", fileName), content, "utf8");
}

describe("ExpertRegistry", () => {
  it("首次启动补齐全部内置专家且保留原 ID", () => {
    const all = registry.listAllExperts();
    expect(all.length).toBeGreaterThanOrEqual(26);
    expect(all.some((expert) => expert.id === "expert-fullstack-coder")).toBe(true);
    expect(all.some((expert) => expert.id === "expert-security-auditor")).toBe(true);
    expect(all.some((expert) => expert.id === "expert-test-verifier")).toBe(true);
    expect(all.filter((expert) => expert.domain === "engineering").length).toBeGreaterThan(8);
    expect(all.some((expert) => expert.domain === "ai-data")).toBe(true);
    expect(all.some((expert) => expert.domain === "product-design")).toBe(true);
    expect(all.some((expert) => expert.domain === "business")).toBe(true);
  });

  it("旧版 allowedTools 精确权限不被能力包推断扩大，routingTriggers 合并进 skills", () => {
    writeExpert("legacy.md", `---
id: legacy-expert
name: 旧专家
description: 旧配置
allowedTools:
  - fs.readFile
  - git.diff
routingTriggers: [历史触发词]
---
只读工作准则
`);
    registry.reload();
    const expert = registry.getAnyExpert("legacy-expert")!;
    expect(expert.skills).toContain("历史触发词");
    expect(expert.domain).toBe("general");
    expect(expert.capabilities).toEqual(["read", "git"]);
    expect(registry.getExactAllowedTools(expert)).toEqual(["fs.readFile", "git.diff"]);

    registry.saveExpert({
      id: expert.id,
      name: expert.name,
      description: expert.description,
      domain: expert.domain,
      skills: expert.skills,
      capabilities: expert.capabilities,
      verification: [],
      systemPrompt: "只更新工作准则，不应扩权"
    });
    expect(registry.getExactAllowedTools(registry.getAnyExpert(expert.id)!)).toEqual(["fs.readFile", "git.diff"]);
  });

  it("新建精简专家、启停、复制、导出、导入和删除形成闭环", () => {
    const saved = registry.saveExpert({
      id: "expert-custom-test",
      name: "测试专家",
      description: "用于验证 CRUD",
      domain: "ai-data",
      skills: ["评测", "Prompt"],
      capabilities: ["read", "terminal"],
      verification: ["结果可复现"],
      systemPrompt: "你是测试专家。"
    });
    expect(saved.allowedTools).toContain("fs.readFile");
    expect(saved.allowedTools).toContain("pty.execCommand");
    expect(saved.allowedTools).not.toContain("fs.writeFile");

    registry.setEnabled(saved.id, false);
    expect(registry.getExpert(saved.id)).toBeUndefined();
    expect(registry.listAllExperts().find((expert) => expert.id === saved.id)?.disabledBy).toEqual(["user"]);
    registry.setEnabled(saved.id, true);
    expect(registry.getExpert(saved.id)).toBeDefined();

    const copy = registry.duplicateExpert(saved.id);
    expect(copy.id).not.toBe(saved.id);
    expect(copy.source).toBe("custom");

    const exported = registry.exportExperts([saved.id]);
    expect(exported).toHaveLength(1);
    expect(exported[0].content).toContain("domain: \"ai-data\"");

    const imported = registry.importExperts(
      [{ fileName: "copy.md", content: exported[0].content }],
      { rename: true }
    );
    expect(imported.imported).toHaveLength(1);

    registry.deleteExpert(copy.id);
    expect(registry.getAnyExpert(copy.id)).toBeUndefined();
  });

  it("内置专家允许修改标记和显式恢复，不允许直接删除", () => {
    const id = "expert-frontend-engineer";
    const original = registry.getAnyExpert(id)!;
    registry.saveExpert({
      id,
      name: original.name,
      description: "本地修改",
      domain: original.domain,
      skills: original.skills,
      capabilities: ["read"],
      verification: [],
      systemPrompt: "本地自定义提示词"
    });
    expect(registry.getAnyExpert(id)?.modified).toBe(true);
    expect(() => registry.deleteExpert(id)).toThrow(/内置专家/);
    const restored = registry.resetBuiltinExpert(id);
    expect(restored.description).toContain("React");
    expect(restored.modified).toBe(false);
  });

  it("用户修改过的内置文件重启时不被覆盖", () => {
    const id = "expert-backend-api";
    const file = path.join(tempHome, "experts", "backend-api.md");
    const modified = fs.readFileSync(file, "utf8").replace("负责服务端逻辑", "本地定制后端职责");
    fs.writeFileSync(file, modified, "utf8");
    const reopened = new ExpertRegistry({
      expertsDir: path.join(tempHome, "experts"),
      stateFile: path.join(tempHome, "expert-state.json"),
      watch: false
    });
    expect(reopened.getAnyExpert(id)?.description).toContain("本地定制后端职责");
    reopened.close();
  });

  it("非法 ID 和缺失提示词会被拒绝", () => {
    expect(() => registry.saveExpert({
      id: "../escape",
      name: "非法",
      description: "",
      domain: "general",
      skills: [],
      capabilities: ["read"],
      verification: [],
      systemPrompt: "x"
    })).toThrow(/只能包含/);
    expect(() => ExpertConfigSchema.parse({ id: "x", name: "x", systemPrompt: "" })).toThrow();
  });

  it("专家默认仅手动调用，只有显式设为 auto 时才进入自动路由列表", () => {
    expect(registry.listExperts().every((expert) => expert.invocationMode === "manual")).toBe(true);
    expect(registry.listAutoRoutableExperts()).toEqual([]);

    const saved = registry.saveExpert({
      id: "expert-auto-optin",
      name: "自动路由测试专家",
      description: "显式允许自动路由",
      domain: "engineering",
      skills: ["性能优化"],
      capabilities: ["read", "code"],
      verification: [],
      invocationMode: "auto",
      systemPrompt: "你是性能优化专家。"
    });
    expect(saved.invocationMode).toBe("auto");
    expect(registry.listAutoRoutableExperts().map((e) => e.id)).toEqual(["expert-auto-optin"]);

    registry.reload();
    expect(registry.getExpert("expert-auto-optin")?.invocationMode).toBe("auto");
  });
});

describe("expert routing", () => {
  it("按语义把安全、前端、产品和数据任务排到对应专家", () => {
    const experts = registry.listExperts();
    const cases: Array<[string, string]> = [
      ["审查这次改动的 SQL 注入和越权风险", "expert-security-auditor"],
      ["优化 React 页面首屏和无障碍交互", "expert-frontend-engineer"],
      ["整理需求并输出 PRD 与验收标准", "expert-product-manager"],
      ["分析销售数据并建立指标口径", "expert-data-analyst"],
      ["设计 RAG 向量检索与模型评测方案", "expert-llm-rag-engineer"]
    ];
    for (const [prompt, expected] of cases) {
      const top = rankExperts(experts, prompt, 3);
      expect(top.map((match) => match.expert.id), prompt).toContain(expected);
    }
  });
});
