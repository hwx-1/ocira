import { expect, test } from "vitest";
import { resolveTurnIntent } from "../orchestrator/prompt-intent.js";
import { planDocuments } from "./document-intent.js";
import { replyDraft } from "./reply-draft.js";

test.each([
  ["梳理这四个项目，方便新人快速上手", ["md"]],
  ["帮我从零开始学习这四个项目", ["md"]],
  ["画一张系统架构图", ["md"]],
  ["根据 README.md 和设计.docx，生成可打印的项目报告", ["pdf"]],
  ["参考 README.md，生成 PDF", ["pdf"]],
  ["请编写项目设计文档", ["md"]],
  ["出一份登录页的交互设计方案", ["md"]],
  ["给我一份项目交接手册", ["md"]],
  ["帮我整理一份会议纪要", ["docx"]],
  ["整理一个可编辑的需求说明书", ["docx"]],
  ["写一份可打印的分析报告", ["pdf"]],
  ["生成项目报告，同时导出 PDF 和 Word", ["pdf", "docx"]],
  ["把这份 PDF 转成 Word", ["docx"]],
  ["将 Word 整理成新人学习指南", ["md"]],
  ["制作项目汇报幻灯片", ["pptx"]],
  ["Write a design doc for the dashboard", ["md"]],
  ["Convert the Word document to PDF", ["pdf"]],
  ["Prepare a printable onboarding guide", ["pdf"]],
  ["把会议纪要导出为 Markdown", ["md"]],
  ["生成一份 Excel 表格", ["xlsx"]],
  ["帮我导出一个 xlsx 文件", ["xlsx"]],
  ["做一份季度预算表", ["xlsx"]],
  ["生成项目报告，同时导出 Word 和 Excel", ["docx", "xlsx"]],
  ["帮我调研一下主流 AI Agent 框架的优缺点", ["md"]],
  ["帮我调研一下主流 AI Agent 框架，输出一份调研报告", ["docx"]],
  ["用 Figma 生成登录页设计稿，同时输出一份设计说明文档 PDF", ["pdf"]]
] as const)("根据用户请求选择文件格式 %s", (request, formats) => {
  expect(planDocuments(request)?.formats).toEqual(formats);
});

test.each([
  "把 README.md 和 package.json 对比并输出结论", "实现，可以生成相关文件，自动输出 PDF Word",
  "怎么生成 PDF？", "给我解释 README.md 的内容", "只在聊天里回复，整理一份设计方案",
  "整理一份周报，不需要生成文件", "不用导出 PDF，直接回答", "教我写一份设计文档",
  "修改 README.md 并编写项目文档", "生成 PDF 的按钮报错了", "帮我实现自动导出 Word 和 PDF 的功能",
  "请分析这个 PDF 并输出结论", "按 Markdown 格式回答", "How can I export a PDF?",
  "Write a report without creating any files", "生成代码：\n```txt\n请生成 PDF\n```",
  "解释下方要求\n> 输出一份 PPT", "请帮我梳理下两个目录的不同", "请在 docs/ 里更新 README.md",
  "帮我调研一下主流 AI Agent 框架，只在聊天里回复",
  "用 Figma 生成登录页设计稿"
])("不把问答、禁止导出、开发任务或引用当作交付请求 %s", request => {
  expect(planDocuments(request)).toBeUndefined();
});

test("文档与工作区改动独立验收", () => {
  expect(resolveTurnIntent("编写项目架构设计文档")).toBe("default");
  expect(resolveTurnIntent("修改项目代码，并编写项目设计文档")).toBe("edit");
  expect(resolveTurnIntent("编写项目测试代码")).toBe("edit");
  expect(planDocuments("整理一套新人指南，含合并版和分篇文件")?.splitChapters).toBe(true);
});

test("仅从完整回复提取正文，保留表格、代码和图源", () => {
  const diagram = ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n");
  const response = ["## 登录设计", "## 交互流程", diagram, "", "## 组件", "| 名称 |", "| --- |", "| 登录框 |"].join("\n");
  expect(replyDraft(response, "设计文档")).toEqual({ title: "登录设计", sections: [
    { heading: "交互流程", paragraphs: [diagram] },
    { heading: "组件", paragraphs: ["| 名称 |\n| --- |\n| 登录框 |"] }
  ] });
  expect(replyDraft("## 项目进度\n已经完成接口联调。", "周报")?.sections).toEqual([
    { heading: "项目进度", paragraphs: ["已经完成接口联调。"] }
  ]);
  for (const reply of ["## 结果\n已生成。[下载](file.pdf)", "好的，已经生成。", "## 报告\n请提供数据。", "## 标题\n", "# 标题\n```js\nconst x = 1",
    "## 文档\n[点击下载](sandbox:/tmp/fake.docx)", "## 需要帮助\n你能提供具体内容吗？"]) {
    expect(replyDraft(reply, "报告")).toBeUndefined();
  }
});
