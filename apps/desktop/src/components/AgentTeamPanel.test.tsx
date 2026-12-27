import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpertConfigSchema, type BotInfo, type TaskModelOption } from "@myagent/protocol-sdk";
import { setLanguage } from "../lib/i18n";
import { AgentTeamPanel } from "./AgentTeamPanel";
import { ExpertsPanel } from "./ExpertsPanel";

const preset = ExpertConfigSchema.parse({
  id: "template", name: "Writing style", description: "Short and readable", skills: ["Review"],
  systemPrompt: "PRIVATE_SYSTEM_TEXT", allowedTools: ["fs.editFile"], source: "custom"
});
const bot: BotInfo = {
  id: "editor", name: "Annie", avatar: "book", persona: "Proofread <sample>.", preferredModelId: "p1",
  reasoningEffort: "high", expertId: preset.id, expertBinding: "manual", projectPath: "/private-folder/project",
  directory: "/private-folder/profile", approvalMode: "manual", createdBy: "PRIVATE_ACCOUNT",
  enabled: true, createdAt: 1234, updatedAt: 5678
};
const stub = vi.fn();
const templates = { experts: [preset], onClose: stub, onRefresh: stub, onSave: stub, onDelete: stub,
  onSetEnabled: stub, onDuplicate: stub, onResetBuiltin: stub, onExport: stub, onImport: stub };
const route: TaskModelOption = {
  logicalModelId: "p1", id: "endpoint", source: "byok", displayName: "Text Pro", actualModelName: "upstream",
  personal: { baseUrl: "https://PRIVATE_ENDPOINT.invalid", providerType: "openai-compatible" },
  enabled: true, available: true, capabilities: ["coding"]
};
function html(overrides: Partial<React.ComponentProps<typeof AgentTeamPanel>> = {}) {
  return renderToStaticMarkup(<AgentTeamPanel {...templates} bots={[bot]} models={[]} taskModels={[route]}
    projects={[{ name: "Writing workspace", path: bot.projectPath!, createdAt: 1 }]}
    groups={[{ id: "team", name: "Editorial", memberIds: [bot.id], projectPath: bot.projectPath!,
      isolation: "local", createdAt: 1, updatedAt: 1 }]}
    profiles={{ create: stub, update: stub }} onSync={stub} onManage={stub} onChat={stub} onUseAgent={stub}
    chatBusy={false} chatProject={bot.projectPath!} {...overrides} />);
}
afterEach(() => setLanguage("zh"));

describe("Agent Team roster", () => {
  it("shows only saved members, their public configuration, bindings and separate task boundaries", () => {
    const output = html();
    expect(output).toContain("智能体团队");
    expect(output).toContain('aria-label="成员详情"');
    expect(output.match(/data-team-select=/g)).toHaveLength(1);
    expect(output).toContain('data-team-detail="editor"');
    for (const value of ["Annie", "Proofread &lt;sample&gt;.", "Writing style", "Writing workspace", "Editorial",
      "Text Pro", "high", "人工审批", "不调用工具", "单独对话", "在对话中选用"]) expect(output).toContain(value);
    expect(output).not.toMatch(/PRIVATE_|private-folder|fs.editFile|Short and readable|data-expert-detail/);
  });

  it("distinguishes a disabled member, a project mismatch, a local-only model and an offline engine", () => {
    expect(html({ bots: [{ ...bot, enabled: false }] })).toContain("成员已停用");
    expect(html({ chatProject: "/other" })).toContain("当前对话与成员项目不匹配");
    expect(html({ taskModels: [{ ...route, source: "local" }] })).toContain("不支持本机或插件模型");
    expect(html({ chatBusy: true })).toContain("当前对话正忙");
    const offline = html({ connected: false });
    expect(offline).toContain("只能查看已加载的资料");
    expect(offline).toContain("Annie");
    expect(offline).toMatch(/<button[^>]*disabled[^>]*>在对话中选用/);
    expect(offline).not.toContain("执行中");
  });

  it("does not promote a legacy link or a missing template to an active assignment", () => {
    expect(html({ bots: [{ ...bot, expertBinding: undefined }] })).toContain("旧绑定，未生效");
    expect(html({ experts: [] })).toContain("template（未找到）");
    expect(html({ bots: [{ ...bot, expertBinding: "none" }] })).not.toContain("Writing style");
    const output = renderToStaticMarkup(<ExpertsPanel {...templates} onShowMembers={stub} members={[
      bot, { ...bot, id: "old", name: "Deprecated", expertBinding: "legacy" }
    ]} initialExpertId={preset.id} />);
    expect(output).toContain("关联成员");
    expect(output).toContain("Annie");
    expect(output).not.toContain("Deprecated");
    expect(output).not.toContain("PRIVATE_SYSTEM_TEXT");
  });

  it("uses English labels, automatic defaults and no fake members while loading", () => {
    setLanguage("en");
    const output = html({ bots: [{ ...bot, preferredModelId: null, reasoningEffort: undefined }] });
    for (const label of ["Agent Team", "Role templates", "Automatic", "Model default", "Select in chat", "Bot settings"]) {
      expect(output).toContain(label);
    }
    const empty = html({ bots: [] });
    expect(empty).toContain("Loading");
    expect(empty).not.toContain("data-team-select");
    expect(empty).not.toContain("Writing style");
  });
});

it("returns to the member opened in settings or chat while retaining the roster", () => {
  const other = { ...bot, id: "ops", name: "Release manager", enabled: false };
  const output = html({ bots: [bot, other], initialMemberId: other.id, onCreateFrom: vi.fn() });
  expect(output).toContain('data-team-detail="ops"');
  expect(output).toContain('data-team-select="editor"');
  expect(output).toContain("成员已停用");
  expect(output).toContain("场景模板");
  expect(output).toContain("导入成员配置");
  expect(html({ initialMemberId: "deleted" })).toContain('data-team-detail="editor"');
});
