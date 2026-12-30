import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildSummonedSkillsPrompt,
  requireSummonedSkillsPrompt,
  readLocalSkillByIdOrName,
  readLocalSkillContent,
  scopedSkillOptions,
  scanLocalSkills
} from "./local-skills.js";

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

let tempDir: string;
let homeDir: string;
let myagentHome: string;
let projectDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-local-skills-"));
  homeDir = path.join(tempDir, "home");
  myagentHome = path.join(homeDir, ".myagent");
  projectDir = path.join(tempDir, "project");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("scanLocalSkills 本机已安装 Skills 发现", () => {
  it("停用登记后默认目录不再将同一文件作为另一项技能召回", async () => {
    const file = path.join(homeDir, ".agents", "skills", "demo", "SKILL.md");
    write(file, "---\nname: demo\ndescription: fixture\n---\n\n# demo");
    const { PluginScanner } = await import("../plugin-scanner/scanner.js");
    const scan = await new PluginScanner({ home: homeDir }).scan({ explicitOnly: true, explicitPaths: [file] });
    const record = scan.plugins.find(item => item.kinds.includes("skill"))!;
    const options = scopedSkillOptions({ home: homeDir, pluginRecords: [{ ...record, trusted: true, status: "disabled" }] });
    expect(scanLocalSkills(options)).toEqual([]);
    expect(() => readLocalSkillByIdOrName({ name: "demo" }, options)).toThrow();
  });

  it("扫描多来源用户目录（Agents / Claude / Codex / Cursor / Trae / Antigravity / MyAgent）并支持符号链接去重", () => {
    const sharedDir = path.join(homeDir, ".agents", "skills", "frontend-design");
    write(
      path.join(sharedDir, "SKILL.md"),
      "---\nname: frontend-design\ndescription: Distinctive UI design guidance\n---\n\n# Frontend Design\nBody details.\n"
    );
    // 模拟 npx skills add 常见的符号链接安装方式：~/.claude/skills/frontend-design -> ~/.agents/skills/frontend-design
    fs.mkdirSync(path.join(homeDir, ".claude", "skills"), { recursive: true });
    fs.symlinkSync(sharedDir, path.join(homeDir, ".claude", "skills", "frontend-design"), process.platform === "win32" ? "junction" : "dir");

    // 符号链接指向外部独立目录，仅存在于 ~/.cursor/skills 中也应可被发现
    const externalSkill = path.join(tempDir, "external-pack", "icon-design");
    write(
      path.join(externalSkill, "SKILL.md"),
      "---\nname: icon-design\ndescription: Use when: building feature sections or navigation\n---\n\nPick Lucide icons.\n"
    );
    fs.mkdirSync(path.join(homeDir, ".cursor", "skills"), { recursive: true });
    fs.symlinkSync(externalSkill, path.join(homeDir, ".cursor", "skills", "icon-design"), process.platform === "win32" ? "junction" : "dir");

    write(
      path.join(homeDir, ".gemini", "antigravity", "skills", "antigravity-helper", "SKILL.md"),
      "# Antigravity Helper\n\nNo frontmatter paragraph fallback.\n"
    );
    write(
      path.join(myagentHome, "skills", "my-custom", "SKILL.md"),
      "---\nname: my-custom\ndescription: Custom MyAgent skill\n---\n\nCustom instructions.\n"
    );

    const skills = scanLocalSkills({ home: homeDir, myagentHome });
    const names = skills.map((s) => s.name);

    expect(names).toContain("frontend-design");
    expect(names.filter((n) => n === "frontend-design")).toHaveLength(1);
    expect(names).toContain("icon-design");
    expect(names).toContain("antigravity-helper");
    expect(names).toContain("my-custom");

    const iconSkill = skills.find((s) => s.name === "icon-design")!;
    expect(iconSkill.description).toContain("Use when: building feature sections");
    expect(iconSkill.sourceLabel).toBe("Cursor");

    const agSkill = skills.find((s) => s.name === "antigravity-helper")!;
    expect(agSkill.description).toBe("No frontmatter paragraph fallback.");
    expect(agSkill.sourceLabel).toBe("Antigravity");
  });

  it("当前工作区项目 Skill 优先于全局同名 Skill，且支持按 id 或 name 读取与构造召唤提示词", () => {
    write(
      path.join(homeDir, ".agents", "skills", "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Global deploy check\n---\n\nGLOBAL_BODY\n"
    );
    write(
      path.join(projectDir, ".agents", "skills", "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Project deploy check\n---\n\nPROJECT_BODY_OVERRIDE\n"
    );

    const options = { home: homeDir, myagentHome, workspacePath: projectDir };
    const skills = scanLocalSkills(options);
    const matched = skills.filter((s) => s.name === "deploy-check");
    expect(matched).toHaveLength(1);
    expect(matched[0].scope).toBe("project");

    const byName = readLocalSkillByIdOrName({ name: "deploy-check" }, options);
    expect(byName.content).toContain("PROJECT_BODY_OVERRIDE");

    const built = buildSummonedSkillsPrompt(["deploy-check", "non-existent"], options);
    expect(built.resolved.map((s) => s.name)).toEqual(["deploy-check"]);
    expect(built.missing).toEqual(["non-existent"]);
    expect(built.prompt).toContain("PROJECT_BODY_OVERRIDE");
    expect(built.prompt).toContain("/deploy-check");
  });

  it("显式要求必须完整满足，仅允许当前项目；不能借其它已登记项目或外链跨界", () => {
    const options = { home: homeDir, myagentHome, workspacePath: projectDir, projectPaths: [path.join(tempDir, "other")] };
    const skillFile = (root: string, name: string) => path.join(root, ".agents", "skills", name, "SKILL.md");
    const skill = (name: string, size: number) => "---\nname: " + name + "\ndescription: fixture\n---\n" + "技".repeat(size);
    write(skillFile(projectDir, "allowed"), skill("allowed", 6000));
    write(skillFile(options.projectPaths[0], "forbidden"), skill("forbidden", 10));
    expect(requireSummonedSkillsPrompt(["allowed"], options).prompt).toContain("技".repeat(6000));
    expect(() => requireSummonedSkillsPrompt(["allowed", "forbidden"], options)).toThrow(/当前项目/);
    fs.symlinkSync(path.dirname(skillFile(options.projectPaths[0], "forbidden")),
      path.dirname(skillFile(projectDir, "linked")), process.platform === "win32" ? "junction" : "dir");
    expect(() => requireSummonedSkillsPrompt(["forbidden"], options)).toThrow(/当前项目/);
    write(skillFile(projectDir, "huge"), skill("huge", 28001));
    expect(() => requireSummonedSkillsPrompt(["huge"], options)).toThrow(/28000/);
    for (const name of ["one", "two"]) write(skillFile(projectDir, name), skill(name, 24500));
    expect(() => requireSummonedSkillsPrompt(["one", "two"], options)).toThrow(/48000/);
  });

  it("支持 Bot 专属 skills 目录并以最高优先级排在列表前部", () => {
    const botSkillsDir = path.join(myagentHome, "bots", "bot_1", "skills");
    write(
      path.join(botSkillsDir, "release-flow", "SKILL.md"),
      "---\nname: release-flow\ndescription: Bot release checklist\n---\n\nRun pnpm release.\n"
    );
    write(
      path.join(homeDir, ".agents", "skills", "other-skill", "SKILL.md"),
      "---\nname: other-skill\ndescription: Other\n---\n\nOther body.\n"
    );

    const skills = scanLocalSkills({ home: homeDir, myagentHome, botSkillsDir, botName: "发布助手" });
    expect(skills[0].name).toBe("release-flow");
    expect(skills[0].scope).toBe("bot");
    expect(skills[0].sourceLabel).toBe("Bot · 发布助手");
  });

  it("根目录单文件声明式 Skill 不把 README.md 识别为技能", () => {
    const root = path.join(homeDir, ".agents", "skills");
    write(path.join(root, "README.md"), "---\nname: readme\ndescription: 目录说明\n---\n\n说明\n");
    write(path.join(root, "guide.md"), "---\nname: guide\ndescription: 单文件声明式技能\n---\n\nSingle file body.\n");

    const names = scanLocalSkills({ home: homeDir, myagentHome }).map((s) => s.name);
    expect(names).toContain("guide");
    expect(names).not.toContain("readme");
  });

  it("目录层级上限为 3：更深的 SKILL.md 不会被扫描", () => {
    const root = path.join(homeDir, ".agents", "skills");
    write(path.join(root, "a", "b", "c", "SKILL.md"), "---\nname: depth-three\ndescription: 三层\n---\n");
    write(path.join(root, "x", "y", "z", "w", "SKILL.md"), "---\nname: depth-four\ndescription: 四层\n---\n");

    const names = scanLocalSkills({ home: homeDir, myagentHome }).map((s) => s.name);
    expect(names).toContain("depth-three");
    expect(names).not.toContain("depth-four");
  });

  it("readLocalSkillContent 拒绝越界路径、超过 1MB 与二进制文件", () => {
    const root = path.join(homeDir, ".agents", "skills", "guarded");
    write(path.join(root, "SKILL.md"), "---\nname: guarded\ndescription: fixture\n---\n\nbody\n");
    const outside = path.join(tempDir, "outside.md");
    write(outside, "---\nname: outside\ndescription: fixture\n---\n");
    expect(() => readLocalSkillContent({ filePath: outside, rootDir: root })).toThrow(/越界/);

    const big = path.join(root, "big", "SKILL.md");
    write(big, "---\nname: big\ndescription: fixture\n---\n" + "x".repeat(1024 * 1024));
    expect(() => readLocalSkillContent({ filePath: big, rootDir: root })).toThrow(/1MB/);

    const binary = path.join(root, "blob", "SKILL.md");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, Buffer.concat([Buffer.from("---\nname: blob\n---\n"), Buffer.from([0, 1, 0])]));
    expect(() => readLocalSkillContent({ filePath: binary, rootDir: root })).toThrow(/二进制/);
  });
});
