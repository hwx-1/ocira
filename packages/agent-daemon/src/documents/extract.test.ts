import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractDocument, MAX_DOCUMENT_BYTES } from "./extract.js";

function officeZip(parts: Record<string, string>): Buffer {
  const records: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const xml = Buffer.from(text);
    const zipped = deflateRawSync(xml);
    const local = Buffer.alloc(30);
    const central = Buffer.alloc(46);
    const checksum = crc32(xml);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(zipped.length, 18);
    local.writeUInt32LE(xml.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(zipped.length, 20);
    central.writeUInt32LE(xml.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    records.push(local, name, zipped);
    directory.push(central, name);
    offset += local.length + name.length + zipped.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, central, end]);
}

function samplePdf(contents: string): Buffer {
  const bytes = Buffer.from(contents, "ascii");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + bytes.length + " >>\nstream\n" + contents + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let document = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const position = document.length;
    document += String(i + 1) + " 0 obj\n" + object + "\nendobj\n";
    return position;
  });
  const startxref = document.length;
  document += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) document += offset.toString().padStart(10, "0") + " 00000 n \n";
  document += "trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n" + startxref + "\n%%EOF\n";
  return Buffer.from(document, "ascii");
}

const wordNs = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const pptNs = "http://schemas.openxmlformats.org/presentationml/2006/main";
const drawingNs = "http://schemas.openxmlformats.org/drawingml/2006/main";
const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNs = "http://schemas.openxmlformats.org/package/2006/relationships";

const docx = (contents: string) => officeZip({
  "word/document.xml": '<w:document xmlns:w="' + wordNs + '"><w:body>' + contents + "</w:body></w:document>",
  "word/_rels/document.xml.rels": '<Relationships xmlns="' + packageNs + '"><Relationship Id="rId1" TargetMode="External" Target="https://example.invalid/fixture" Type="' + relNs + '/image"/></Relationships>',
  "word/vbaProject.bin": "Ignored non-document stream"
});
const slide = (message: string) => '<p:sld xmlns:p="' + pptNs + '" xmlns:a="' + drawingNs + '"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>' + message + '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
const pptx = (target2 = "slides/slide2.xml") => officeZip({
  "ppt/presentation.xml": '<p:presentation xmlns:p="' + pptNs + '" xmlns:r="' + relNs + '"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
  "ppt/_rels/presentation.xml.rels": '<Relationships xmlns="' + packageNs + '"><Relationship Id="rId1" Target="slides/slide1.xml" Type="' + relNs + '/slide"/><Relationship Id="rId2" Target="' + target2 + '" Type="' + relNs + '/slide"/></Relationships>',
  "ppt/slides/slide1.xml": slide("后播放 &amp; 结束"),
  "ppt/slides/slide2.xml": slide("先播放")
});

describe("document extraction", () => {
  it("extracts DOCX paragraphs and escaped text without loading macros or relationships", async () => {
    const input = docx("<w:p><w:r><w:t>项目 &amp; 原型</w:t><w:tab/><w:t>完成</w:t></w:r></w:p><w:p><w:r><w:t>下一步</w:t></w:r></w:p>");
    expect(await extractDocument(input, "docx")).toBe("项目 & 原型\t完成\n下一步");
  });

  it("preserves PowerPoint presentation order rather than sorting part filenames", async () => {
    expect(await extractDocument(pptx(), "pptx")).toBe("[第 1 张幻灯片]\n先播放\n\n[第 2 张幻灯片]\n后播放 & 结束");
    await expect(extractDocument(pptx("https://example.invalid/slide.xml"), "pptx")).rejects.toThrow(/外部资源/);
  });

  it("extracts text from a real PDF and identifies PDFs without selectable text", async () => {
    const text = await extractDocument(samplePdf("BT /F1 24 Tf 55 720 Td (Ocira PDF report) Tj ET"), "pdf");
    expect(text).toBe("[第 1 页]\nOcira PDF report");
    await expect(extractDocument(samplePdf("q 20 10 30 40 re f Q"), "pdf")).rejects.toThrow(/OCR/);
  }, 20_000);

  it("reads UTF-8 and BOM-marked UTF-16 text without manipulating CSV formulas", async () => {
    expect(await extractDocument(Buffer.from("标题,数量\r\n条目,2\r\n=1+1,3"), "text")).toBe("标题,数量\n条目,2\n=1+1,3");
    const utf16 = Buffer.concat([Buffer.from([255, 254]), Buffer.from("中文 Markdown", "utf16le")]);
    expect(await extractDocument(utf16, "text")).toBe("中文 Markdown");
    await expect(extractDocument(Buffer.from([9, 0, 8]), "text")).rejects.toThrow(/二进制/);
  });

  it("rejects unsafe XML and oversized compressed office document parts", async () => {
    const unsafe = officeZip({ "word/document.xml": '<!DOCTYPE test SYSTEM "https://example.invalid/fixture"><test />' });
    await expect(extractDocument(unsafe, "docx")).rejects.toThrow(/实体/);
    await expect(extractDocument(docx("<w:p><w:r><w:t>" + "a".repeat(4 * 1024 * 1024) + "</w:t></w:r></w:p>"), "docx")).rejects.toThrow(/解压后/);
  });

  it("limits input and output and reports corrupt or unsupported formats", async () => {
    await expect(extractDocument(new Uint8Array(MAX_DOCUMENT_BYTES + 1), "text")).rejects.toThrow(/6 MiB/);
    await expect(extractDocument(Buffer.from("not an archive"), "docx")).rejects.toThrow(/格式/);
    await expect(extractDocument(Buffer.from("not a pdf"), "pdf")).rejects.toThrow(/PDF/);
    expect(await extractDocument(Buffer.from("a".repeat(70_000)), "text")).toMatch(/\[文档过长，已截断\]$/);
  });
});
