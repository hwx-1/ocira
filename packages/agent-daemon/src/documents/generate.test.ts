import { inflateRawSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { extractDocument } from "./extract.js";
import { generateDocument, type DocumentInput } from "./generate.js";

const data: Omit<DocumentInput, "format"> = {
  title: "移动端协作报告",
  sections: [{ heading: "项目进度", paragraphs: ["已完成 & 验证 <全文>。"], bullets: ["保留中文内容"] }]
};

/** Read the generated ZIP's central directory and decode the required XML parts. */
function fileFromZip(bytes: Uint8Array, path: string): string {
  const zip = Buffer.from(bytes);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("Not a ZIP archive");
  let offset = zip.readUInt32LE(end + 16);
  while (zip.readUInt32LE(offset) === 0x02014b50) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (name === path) {
      const packed = zip.readUInt32LE(offset + 20);
      const local = zip.readUInt32LE(offset + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const payload = zip.subarray(start, start + packed);
      const method = zip.readUInt16LE(offset + 10);
      if (method !== 0 && method !== 8) throw new Error("Unexpected ZIP compression");
      return (method === 8 ? inflateRawSync(payload) : payload).toString("utf8");
    }
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw new Error("Missing ZIP part: " + path);
}

describe("local document export", () => {
  it("writes editable Word XML with escaped content and true list items", async () => {
    const bytes = await generateDocument({ ...data, format: "docx" });
    expect(fileFromZip(bytes, "[Content_Types].xml")).toContain("wordprocessingml.document.main");
    const xml = fileFromZip(bytes, "word/document.xml");
    expect(xml).toContain("移动端协作报告");
    expect(xml).toContain("已完成 &amp; 验证 &lt;全文&gt;");
    expect(xml).toContain("保留中文内容");
    expect(xml).toContain("<w:numPr>");
  });

  it("writes editable PowerPoint XML, wraps and paginates without dropping content", async () => {
    const paragraphs = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 条独立内容。`);
    const bytes = await generateDocument({
      ...data,
      format: "pptx",
      sections: [{ ...data.sections[0], paragraphs }]
    });
    expect(fileFromZip(bytes, "ppt/slides/slide1.xml")).toContain(data.title);
    expect(fileFromZip(bytes, "ppt/slides/slide2.xml")).toContain(paragraphs[0]);
    const slideCount = [...fileFromZip(bytes, "ppt/presentation.xml").matchAll(/<p:sldId /g)].length;
    expect(slideCount).toBeGreaterThan(2);
    const laterSlides = Array.from({ length: slideCount - 2 }, (_, index) =>
      fileFromZip(bytes, "ppt/slides/slide" + (index + 3) + ".xml")).join("\n");
    expect(laterSlides).toContain(paragraphs.at(-1));
    expect(laterSlides).toContain("保留中文内容");
    expect(laterSlides).toContain("<a:buChar");
  });

  it("embeds the Chinese typeface in a multi-page searchable PDF", async () => {
    const bytes = await generateDocument({
      ...data,
      format: "pdf",
      sections: [{ ...data.sections[0], paragraphs: ["这些中文字段需要嵌入正确的字体。".repeat(200)] }]
    });
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    const document = await PDFDocument.load(bytes);
    expect(document.getTitle()).toBe(data.title);
    expect(document.getPageCount()).toBeGreaterThan(1);
    // The file has font data and a text-to-Unicode map, not a rasterized page.
    expect(document.context.enumerateIndirectObjects().map(([, object]) => object.toString()).join("\n"))
      .toMatch(/\/ToUnicode/);
  });

  it("writes valid multi-sheet Excel OOXML with numeric cells, formula neutralization, and clean round-trip extraction", async () => {
    const bytes = await generateDocument({
      format: "xlsx",
      title: "竞品对比表",
      sections: [],
      tables: [
        {
          name: "框架对比",
          headers: ["框架", "评分", "备注"],
          rows: [
            ["Ocira", "9.5", "原生桌面 & 工作树"],
            ["EvilFormula", "1", "=SUM(A1:A2)"]
          ]
        },
        {
          name: "费用估算",
          headers: ["项目", "月成本"],
          rows: [["云网关", "120"]]
        }
      ]
    });
    expect(fileFromZip(bytes, "[Content_Types].xml")).toContain("spreadsheetml.sheet.main");
    const sheet1 = fileFromZip(bytes, "xl/worksheets/sheet1.xml");
    expect(sheet1).toContain('<c r="B2" s="2" t="n"><v>9.5</v></c>');
    expect(sheet1).toContain("&apos;=SUM(A1:A2)");

    const extracted = await extractDocument(bytes, "xlsx");
    expect(extracted).toContain("[工作表: 框架对比]");
    expect(extracted).toContain("Ocira\t9.5\t原生桌面 & 工作树");
    expect(extracted).toContain("'=SUM(A1:A2)");
    expect(extracted).toContain("[工作表: 费用估算]");
    expect(extracted).toContain("云网关\t120");
  });

  it("extracts Markdown pipe tables into structured Excel sheets automatically", async () => {
    const bytes = await generateDocument({
      format: "xlsx",
      title: "季度汇总",
      sections: [{
        heading: "指标",
        paragraphs: ["| 指标 | Q1 | Q2 |\n| --- | --- | --- |\n| 活跃用户 | 1000 | 1800 |"]
      }]
    });
    const extracted = await extractDocument(bytes, "xlsx");
    expect(extracted).toContain("活跃用户\t1000\t1800");
  });

  it("fails clearly for out-of-range input or unsupported PDF characters", async () => {
    await expect(generateDocument({ ...data, format: "docx", sections: [] })).rejects.toThrow("正文");
    await expect(generateDocument({ ...data, format: "pptx", title: "字".repeat(121) })).rejects.toThrow("长度");
    await expect(generateDocument({ ...data, format: "pdf", title: "测试 🫠" })).rejects.toThrow("PDF 字体");
  });
});
