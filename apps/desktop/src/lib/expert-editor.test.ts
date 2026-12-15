import { ExpertConfigSchema } from "@myagent/protocol-sdk";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPERT_FILTERS, expertDraft, expertSaveInput, filterExpertLibrary, nextExpertId, selectExpertByOffset
} from "./expert-editor";

const legacy = ExpertConfigSchema.parse({
  id: "frontend", name: "界面工程", description: "React 前端细节", domain: "engineering", skills: ["性能"],
  systemPrompt: "修复页面", allowedTools: ["fs.editFile"], source: "builtin",
  modelPreference: { tier: "tool_use", temperature: 0.25 }
});
const noTools = ExpertConfigSchema.parse({
  id: "design", name: "设计助手", description: "设计研究", domain: "product-design", skills: ["视觉"],
  systemPrompt: "整理发现", capabilities: [], disabledBy: ["plugin"], source: "plugin"
});

describe("expert list model", () => {
  it("searches multiple normalized terms and filters domain, provenance and availability together", () => {
    expect(filterExpertLibrary([legacy, noTools], { ...DEFAULT_EXPERT_FILTERS, query: "Ｒｅａｃｔ 性能", source: "builtin", state: "enabled" })).toEqual([legacy]);
    expect(filterExpertLibrary([legacy, noTools], { ...DEFAULT_EXPERT_FILTERS, domain: "product-design", source: "plugin", state: "disabled" })).toEqual([noTools]);
    expect(filterExpertLibrary([legacy, noTools], { ...DEFAULT_EXPERT_FILTERS, query: "设计", state: "enabled" })).toEqual([]);
  });

  it("uses the current selection when visible and only moves within existing rows", () => {
    expect(nextExpertId([legacy, noTools], noTools.id)).toBe(noTools.id);
    expect(nextExpertId([legacy], noTools.id)).toBe(legacy.id);
    expect(nextExpertId([], noTools.id)).toBeNull();
    const ids = [legacy.id, noTools.id];
    expect(selectExpertByOffset(ids, legacy.id, "ArrowDown")).toBe(noTools.id);
    expect(selectExpertByOffset(ids, noTools.id, "Home")).toBe(legacy.id);
    expect(selectExpertByOffset(ids, noTools.id, "ArrowDown")).toBe(noTools.id);
  });
});

describe("expert edit data integrity", () => {
  it("round-trips precise legacy permissions by omitting unchanged capability bundles", () => {
    const draft = expertDraft(legacy);
    expect(draft.tier).toBe("tool_use");
    expect(draft.temperature).toBe("0.25");
    const result = expertSaveInput({ ...draft, name: "新名字", id: "other" }, legacy, new Set());
    expect(result).toMatchObject({ input: { id: legacy.id, name: "新名字", createOnly: false, modelPreference: { tier: "tool_use" } } });
    if ("input" in result) expect(result.input).not.toHaveProperty("capabilities");
  });

  it("distinguishes an intentional empty tool list from untouched legacy no-tools", () => {
    const initial = expertDraft(noTools);
    expect(initial.capabilities).toEqual([]);
    const unchanged = expertSaveInput(initial, noTools, new Set());
    if ("input" in unchanged) expect(unchanged.input).not.toHaveProperty("capabilities");
    expect(expertSaveInput({ ...expertDraft(legacy), capabilities: [] }, legacy, new Set()))
      .toMatchObject({ input: { capabilities: [] } });
  });

  it("rejects duplicate IDs and invalid temperature; strictly creates a new ID", () => {
    const base = { ...expertDraft(), id: "expert-one", name: "First", systemPrompt: "Keep this scoped." };
    expect(expertSaveInput(base, undefined, new Set(["expert-one"]))).toEqual({ issue: "idDuplicate" });
    expect(expertSaveInput({ ...base, id: "../wrong" }, undefined, new Set())).toEqual({ issue: "id" });
    expect(expertSaveInput({ ...base, temperature: "" }, undefined, new Set())).toEqual({ issue: "temperature" });
    expect(expertSaveInput({ ...base, tier: "structured_output", capabilities: [] }, undefined, new Set()))
      .toMatchObject({ input: { createOnly: true, id: "expert-one", capabilities: [], modelPreference: { tier: "structured_output" } } });
  });
});
