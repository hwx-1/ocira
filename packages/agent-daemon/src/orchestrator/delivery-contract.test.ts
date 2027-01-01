import { describe, expect, it } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import { planDocuments } from "../documents/document-intent.js";
import { replyDraft } from "../documents/reply-draft.js";
import { scopeTools } from "../sandbox/write-scope.js";
import { hasExplicitWorkspaceFileTarget } from "./delivery-contract.js";
import { resolveTurnIntent } from "./prompt-intent.js";

describe("unified delivery contract across workspace files and session documents", () => {
  it.each([
    "新增 plans/investigation.md 排查报告，仅改文档，检查格式并交付。",
    "生成 plans/浮层定位.md 排查报告",
    "创建文件 \x60rfc/RFC-001.md\x60",
    "Create ./notes/decisions/menu.md for the investigation",
    "把分析结果写到 docs/report.md",
    "在项目里生成一个 report.md 文件",
    "帮我生成一个 scripts/check.ts 脚本",
    "帮我生成一个 CSV 数据文件",
    "帮我创建一个配置文件 config.json",
    "更新一下 README.md 的安装说明",
    "执行测试并把结果输出到 test-report.txt"
  ])("routes explicit workspace file creation/update to edit intent rather than isolated document artifact: %s", (prompt) => {
    expect(hasExplicitWorkspaceFileTarget(prompt)).toBe(true);
    expect(resolveTurnIntent(prompt)).toBe("edit");
    expect(planDocuments(prompt)).toBeUndefined();
  });

  it.each([
    "阅读 plans/investigation.md 并告诉我结论，不修改文件",
    "基于 plans/investigation.md 生成一份可下载的 PDF",
    "生成 https://example.invalid/plans/report.md 的摘要",
    "以下是上次记录\n> 新增 plans/investigation.md",
    "Create a downloadable report based on plans/notes.md"
  ])("does not infer a destination from a source reference: %s", (prompt) => {
    expect(hasExplicitWorkspaceFileTarget(prompt)).toBe(false);
  });

  it("supports mixed code-fix and standalone document deliverable in the same turn", () => {
    const prompt = "修复导出失败的 bug 并生成一份排查报告 PDF";
    expect(resolveTurnIntent(prompt)).toBe("edit");
    expect(planDocuments(prompt)?.formats).toEqual(["pdf"]);
  });

  it("recognizes everyday Chinese edit requests without requiring narrow keywords", () => {
    expect(resolveTurnIntent("帮我把按钮颜色调成蓝色")).toBe("edit");
    expect(resolveTurnIntent("排查登录报错，顺便修好它")).toBe("edit");
    expect(resolveTurnIntent("把 README.md 和 package.json 对比并输出结论")).toBe("default");
    expect(planDocuments("把 README.md 和 package.json 对比并输出结论")).toBeUndefined();
  });

  it("preserves create_document when scopeTools constrains workspace writePaths", () => {
    const dummy = tool({ parameters: z.object({}), execute: async () => ({ ok: true }) });
    const scoped = scopeTools(
      { "fs.readFile": dummy, "fs.writeFile": dummy, "pty.execCommand": dummy, create_document: dummy },
      "/tmp",
      ["src"]
    );
    expect(scoped.create_document).toBe(dummy);
    expect(scoped["pty.execCommand"]).toBeUndefined();
  });

  it("extracts technical reports containing troubleshooting phrasing and nested chapter headings", () => {
    const technicalReport = [
      "# 排查报告",
      "",
      "## 问题分析",
      "",
      "无法生成文件的原因是意图判定和工具预算叠加导致写工具被过滤。",
      "",
      "## 操作指引",
      "",
      "请先运行 typecheck 再执行单测回归。"
    ].join("\n");
    const parsed = replyDraft(technicalReport, "排查报告");
    expect(parsed?.title).toBe("排查报告");
    expect(parsed?.sections).toHaveLength(2);

    const nestedHeadings = [
      "# 架构文档",
      "",
      "## 1. 概述",
      "",
      "## 2. 模块拆解",
      "",
      "详细说明了核心执行循环与工具分层。"
    ].join("\n");
    const parsedNested = replyDraft(nestedHeadings, "默认标题");
    expect(parsedNested?.sections).toHaveLength(1);
    expect(parsedNested?.sections[0].heading).toContain("2. 模块拆解");
  });
});
