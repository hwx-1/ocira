import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { expertDraft } from "../lib/expert-editor";
import { agentProfilePrefill } from "../lib/named-agent";
import { BotCreateFlow } from "./BotCreateFlow";
import { ExpertEditor } from "./ExpertEditor";

describe("Team forms", () => {
  it("limits role copies to the two public profile fields without splitting UTF-16 characters", () => {
    const prefill = agentProfilePrefill("a".repeat(39) + "🌟", "b".repeat(1999) + "🌟");
    expect(prefill).toEqual({ name: "a".repeat(39), persona: "b".repeat(1999) });
  });

  it("separates the editable fields and marks errors in the correct section", () => {
    const draft = { ...expertDraft(), name: "Reviewer", systemPrompt: "Verify results", temperature: "9" };
    const view = (section: "basic" | "permissions") => renderToStaticMarkup(
      <ExpertEditor section={section} draft={draft} issue="temperature" isNew disabled={false} onChange={vi.fn()} />
    );
    expect(view("basic")).toContain("Verify results");
    expect(view("basic")).not.toContain("Temperature");
    expect(view("permissions")).not.toContain("Verify results");
    expect(view("permissions")).toMatch(/<input[^>]*aria-invalid="true"[^>]*value="9"/);
    expect(view("permissions")).toContain("仅手动调用");
  });

  it("keeps scenario creation, bundle import and limited profile creation distinct", () => {
    const props = { models: [], projects: [], experts: [], templates: [], loadingTemplates: false,
      busy: false, onCancel: vi.fn(), onImport: vi.fn(), onSubmit: vi.fn() };
    const profile = renderToStaticMarkup(<BotCreateFlow {...props} agentProfile={{ prefill: agentProfilePrefill("QA", "Check tests") }} />);
    expect(profile).toContain("Check tests");
    expect(profile).toContain("不绑定模板");
    expect(profile).toContain("推理强度");
    expect(profile).not.toContain("创建后立即对话");
    const scenarios = renderToStaticMarkup(<BotCreateFlow {...props} initialMode="templates" />);
    expect(scenarios).toContain("搜索场景模板");
    expect(scenarios).toContain("从空白开始");
    const bundle = renderToStaticMarkup(<BotCreateFlow {...props} initialMode="import" />);
    expect(bundle).toContain("application/json");
    expect(bundle).toContain("成员配置 JSON");
  });
});
