import React from "react";
import { ExpertConfigSchema } from "@myagent/protocol-sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../lib/i18n";
import { ExpertsPanel } from "./ExpertsPanel";

const expert = ExpertConfigSchema.parse({
  id: "sample", name: "页面体验专家", description: "目标清楚", skills: ["React"], allowedTools: ["fs.editFile"],
  verification: ["运行可访问性检查"], systemPrompt: "不得将此内部指令放入列表或其他面板", source: "plugin", domain: "engineering"
});
const noOp = vi.fn();
function html(connected = true) {
  return renderToStaticMarkup(<ExpertsPanel experts={[expert]} connected={connected} onClose={noOp} onRefresh={noOp}
    onSave={noOp} onDelete={noOp} onSetEnabled={noOp} onDuplicate={noOp} onResetBuiltin={noOp} onExport={noOp} onImport={noOp} />);
}
afterEach(() => setLanguage("zh"));

describe("Role templates modal", () => {
  it("renders one readable list and detail surface, keeping full instructions behind a disclosure", () => {
    const output = html();
    expect(output).toContain('aria-modal="true"');
    expect(output).toContain('aria-label="搜索模板"');
    expect(output).toContain('aria-label="来源"');
    expect(output).toContain('data-expert-select="sample"');
    expect(output).toContain('data-expert-detail="sample"');
    expect(output).toContain("运行可访问性检查");
    expect(output).toContain("实际工具白名单 · 1 项");
    expect(output).toContain("创建副本并编辑");
    expect(output).not.toContain(expert.systemPrompt);
  });
  it("localizes the core actions and reports offline controls disabled", () => {
    setLanguage("en");
    const output = html(false);
    expect(output).toContain("Role templates");
    expect(output).toContain("The local engine is offline");
    expect(output).toMatch(/aria-label="Import template files"[^>]*disabled/);
    expect(output).toMatch(/data-expert-detail-edit="true"[^>]+disabled/);
  });
});

it("keeps instructions out of the overview while exposing the effective permission and edit controls", () => {
  const output = html();
  expect(output).toContain("概览");
  expect(output).toContain("工作指令");
  expect(output).toContain("工具权限");
  expect(output).toContain("筛选模板");
  expect(output).not.toContain("fs.editFile");
  expect(output).not.toContain(expert.systemPrompt);
  expect(output).not.toContain("删除模板");
});
