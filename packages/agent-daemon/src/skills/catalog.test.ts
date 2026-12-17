import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_MANIFEST_SCHEMA_VERSION, type PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import {
  buildPinnedSkillContext,
  buildSkillIndex,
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
