import type { AttachmentInfo } from "@myagent/protocol-sdk";
import { expect, test, vi } from "vitest";
import { createDocumentOutput } from "./document-tools.js";
import type { DocumentPlan } from "./document-intent.js";

vi.mock("../system/attachments.js", () => ({
  saveDocumentArtifact: (bytes: Uint8Array, title: string, format: string) => ({
    id: "att_" + format, name: title + "." + format, size: bytes.length
  })
}));

const step = { toolCallId: "call", messages: [] };
const input = { format: "docx" as const, title: "发布计划", sections: [{ heading: "范围", paragraphs: ["移动应用"] }] };

function collection(formats: DocumentPlan["formats"] = ["docx", "pdf"]) {
  const files: AttachmentInfo[] = [];
  const controller = new AbortController();
  const documents = createDocumentOutput({ formats, defaultTitle: "报告", splitChapters: false },
    file => files.push(file), controller.signal);
  return { ...documents, files, controller };
}

test("一份正文补齐多种格式，跳过已交付文件，正文来自工具而非回复摘要", async () => {
  const round = collection();
  await expect(round.tool.execute!(input, step)).resolves.toMatchObject({ ok: true, link: "[发布计划.docx](artifact:att_docx)" });
  expect(await round.finish("请在下方保存。")).toBe("");
  expect(round.files.map(f => f.name)).toEqual(["发布计划.docx", "发布计划.pdf"]);
  expect(round.files.every(f => f.size > 1000)).toBe(true);
});

test("不保存失败、无正文、未完结、取消或已收回授权的回复", async () => {
  const response = "# 设计方案\n\n## 模块\n\n客户端、服务端。";
  const round = collection(["md"]);
  expect(await round.finish(response, false)).toContain("未生成");
  expect(await round.finish("已完成并保存。")).toContain("未生成");
  await expect(round.tool.execute!(input, step)).resolves.toMatchObject({ ok: false });
  await expect(round.tool.execute!({ ...input, format: "md", sections: [{ heading: "只有标题", paragraphs: [] }] }, step))
    .resolves.toMatchObject({ ok: false });
  expect(await round.finish(response)).toContain("正文不能为空");
  round.disable();
  await expect(round.tool.execute!({ ...input, format: "md" }, step)).resolves.toMatchObject({ ok: false });
  expect(await round.finish(response)).toBe("");
  expect(round.files).toEqual([]);
  const cancelled = collection();
  const pending = cancelled.tool.execute!(input, step);
  cancelled.controller.abort();
  await expect(pending).resolves.toMatchObject({ ok: false });
  expect(await cancelled.finish(response)).toBe("");
  expect(cancelled.files).toEqual([]);
});

test("部分导出失败时保留成功文件并明确告知缺失格式", async () => {
  const round = collection(["pdf", "md"]);
  expect(await round.finish("# 更新说明\n\n## 本周进展\n\n项目已上线 🫠")).toContain("未生成 PDF 文件。PDF 字体");
  expect(round.files.map(f => f.name)).toEqual(["更新说明.md"]);
});
