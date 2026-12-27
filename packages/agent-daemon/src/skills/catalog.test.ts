import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import {
  buildPinnedSkillContext,
  buildSkillIndex,
  buildSkillSources,
  visibleSkillRecord,
  skillPage,
  listEnabledSkills,
  readSkill,
  readSkillResource
} from "./catalog.js";

let tmp: string;
let record: PluginRecordView;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-skill-"));
  const root = path.join(tmp, "skill-a");
  fs.mkdirSync(path.join(root, "references"), { recursive: true });
  fs.writeFileSync(path.join(root, "SKILL.md"), `---\nname: demo-skill\ndescription: 演示技能\n---\n\nSECRET_FULL_BODY_123\n`);
  fs.writeFileSync(path.join(root, "references/notes.md"), "reference-body");
  fs.writeFileSync(path.join(tmp, "outside.md"), "outside-secret");
  record = {
    id: "plugin-source-1",
    manifestId: "demo",
    name: "demo",
    version: "1.0.0",
    description: "",
    kinds: ["skill"],
    provides: ["skills"],
    runtime: "declarative",
    source: { kind: "user-agents", sourceKey: root, root },
    status: "enabled",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp",
    manifest: {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: "demo",
      name: "demo",
      version: "1.0.0",
      description: "",
      kinds: ["skill"],
      provides: ["skills"],
      runtime: "declarative",
      entry: "SKILL.md",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: true,
      metadata: {}
    },
    compatibility: { status: "not-checked", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: 1
  };
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("Skill 索引与按需读取", () => {
  it("初始索引不含全文，readSkill 才返回正文", () => {
    const [skill] = listEnabledSkills([record]);
    const index = buildSkillIndex([skill]);
    expect(index).toContain("demo-skill");
    expect(index).toContain("演示技能");
    expect(index).not.toContain("SECRET_FULL_BODY_123");
    expect(readSkill(skill).content).toContain("SECRET_FULL_BODY_123");
    expect(readSkillResource(skill, "references/notes.md").content).toBe("reference-body");
  });

  it("停用记录不进入索引，也不能读取", () => {
    const skills = listEnabledSkills([{ ...record, enabled: false }]);
    expect(skills).toHaveLength(0);
  });

  it("拒绝 ../、绝对路径和符号链接逃逸", () => {
    const [skill] = listEnabledSkills([record]);
    expect(() => readSkillResource(skill, "../outside.md")).toThrow(/越界|相对路径/);
    expect(() => readSkillResource(skill, path.join(tmp, "outside.md"))).toThrow(/相对路径/);
    const windows = process.platform === "win32";
    const target = windows ? path.join(tmp, "external") : path.join(tmp, "outside.md");
    if (windows) {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "outside.md"), "outside-secret");
    }
    fs.symlinkSync(target, path.join(skill.rootDir, "references/link.md"), windows ? "junction" : "file");
    const resource = windows ? "references/link.md/outside.md" : "references/link.md";
    expect(fs.readFileSync(path.join(skill.rootDir, resource), "utf8")).toBe("outside-secret");
    expect(() => readSkillResource(skill, resource)).toThrow(/越界/);
  });

  it("拒绝二进制和超过大小上限的资源", () => {
    const [skill] = listEnabledSkills([record]);
    fs.writeFileSync(path.join(skill.rootDir, "references/blob.bin"), Buffer.from([0, 1, 2, 0]));
    expect(() => readSkillResource(skill, "references/blob.bin")).toThrow(/二进制/);
    fs.writeFileSync(path.join(skill.rootDir, "references/large.txt"), "x".repeat(512 * 1024 + 1));
    expect(() => readSkillResource(skill, "references/large.txt")).toThrow(/超过/);
  });
});

describe("Skill 固定上下文预算", () => {
  it("逐项保留来源、完整正文与真实状态，单项 24k / 合计 32k 上限不截断", () => {
    const [skill] = listEnabledSkills([{ ...record, pinnedSkills: ["demo-skill"] }]);
    fs.writeFileSync(skill.entryFile, "界".repeat(16000));
    const candidates = buildSkillSources([skill, { ...skill, pluginId: "second" }, { ...skill, pluginId: "third" }]);
    expect(candidates[0]).toMatchObject({ full: expect.stringContaining("界".repeat(16000)) });
    expect(candidates[1]).toMatchObject({ full: expect.stringContaining("second") });
    expect(candidates[2]).toMatchObject({ full: undefined, index: expect.stringMatching(/third.*未载入全文/) });
    fs.appendFileSync(skill.entryFile, "界".repeat(8001));
    expect(buildSkillSources([skill])[0]).toMatchObject({ full: undefined });
  });

  it("分页首尾不切开代理对，完整重组 6000 字中文和补充平面字符", () => {
    const file = { path: "SKILL.md", content: "汉".repeat(1199) + "𠮷" + "字".repeat(4801) };
    const first = skillPage(file);
    expect(first.nextOffset).toBe(1199);
    let page = first;
    let content = page.content;
    while (page.nextOffset !== null) {
      page = skillPage(file, page.nextOffset);
      expect(page.content.length).toBeLessThanOrEqual(1200);
      content += page.content;
    }
    expect(content).toEqual(file.content);
    for (const offset of [1200, -1, 0.2, 7000]) expect(() => skillPage(file, offset)).toThrow(/偏移量/);
  });

  it("未授权、跨项目、双重项目冲突及越界入口不暴露目录元数据", () => {
    const local = { ...record, projectPath: tmp };
    const other = path.join(tmp, "another");
    expect(visibleSkillRecord(local, tmp)).toBe(true);
    expect(visibleSkillRecord(local)).toBe(false);
    expect(visibleSkillRecord(local, other)).toBe(false);
    expect(visibleSkillRecord({ ...local, source: { ...local.source, projectPath: other } }, tmp)).toBe(false);
    expect(visibleSkillRecord({ ...local, trusted: false }, tmp)).toBe(false);
    fs.writeFileSync(path.join(tmp, "outside.md"), "---\nname: secret\ndescription: hidden\n---\n");
    expect(listEnabledSkills([{ ...record, manifest: { ...record.manifest, entry: "../outside.md" } }])).toEqual([]);
  });

  it("只注入固定全文，超预算项明确跳过", () => {
    const pinned = { ...record, pinnedSkills: ["demo-skill"] };
    const [skill] = listEnabledSkills([pinned]);
    const result = buildPinnedSkillContext([skill], 1000);
    expect(result.text).toContain("SECRET_FULL_BODY_123");
    expect(result.included).toEqual(["demo-skill"]);

    const limited = buildPinnedSkillContext([skill], 20);
    expect(limited.text).not.toContain("SECRET_FULL_BODY_123");
    expect(limited.skipped[0].reason).toContain("预算");
  });
});

it("omits a pinned body and its index when the plugin changes before the next model step", async () => {
  const { SkillAccess } = await import("../plugin-runtime/skill-access.js");
  const { fitContextSources } = await import("../context/sources.js");
  const current = { ...record, pinnedSkills: ["demo-skill"] };
  const access = new SkillAccess(() => ({ get: () => current, audit: () => {} }), () => {});
  const sources = access.skillSources(undefined, [current]);
  const fit = () => fitContextSources({ sources, system: "", messages: [], tools: [], window: 8192 });
  expect(fit().system).toContain("SECRET_FULL_BODY_123");
  current.enabled = false;
  expect(fit().system).toBe("");
  current.enabled = true;
  current.fingerprint = "replaced";
  expect(fit().counts).toMatchObject({ contextSkillBodies: 0, contextSkillIndexesOmitted: 1 });
});
