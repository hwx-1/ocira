import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, test } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-attachments-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "attachments.db");

let attachments!: typeof import("./attachments.js");

beforeAll(async () => {
  attachments = await import("./attachments.js");
});

function encoded(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

const samples: Record<string, number[]> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3],
  "image/jpeg": [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3],
  "image/gif": [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3],
  "image/webp": [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 1]
};

test("PNG/JPEG/GIF/WebP magic bytes 与规范 Base64 通过", () => {
  for (const [mimeType, bytes] of Object.entries(samples)) {
    const saved = attachments.saveAttachment({ name: "image", mimeType, data: encoded(bytes) });
    assert.equal(saved.mimeType, mimeType);
    assert.equal(saved.size, bytes.length);
  }
  const dataUrl = `data:image/png;base64,${encoded(samples["image/png"])}`;
  assert.equal(attachments.saveAttachment({ data: dataUrl }).mimeType, "image/png");
});

test("伪装 MIME、损坏图片、非规范 Base64 被拒绝且不落库", () => {
  const before = fs.readdirSync(path.join(home, "uploads")).length;
  assert.throws(
    () => attachments.saveAttachment({ mimeType: "image/png", data: encoded([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) }),
    /内容与声明类型/
  );
  assert.throws(
    () => attachments.saveAttachment({ mimeType: "image/jpeg", data: Buffer.from("not an image").toString("base64") }),
    /内容与声明类型/
  );
  assert.throws(
    () => attachments.saveAttachment({ mimeType: "image/png", data: "iVBORw0KGgo" }),
    /规范的 Base64/
  );
  assert.throws(
    () => attachments.saveAttachment({ mimeType: "image/png", data: "Zh==" }),
    /编码不规范/
  );
  assert.throws(
    () => attachments.saveAttachment({ mimeType: "image/svg+xml", data: encoded([1, 2, 3]) }),
    /不支持的图片类型/
  );
  assert.equal(fs.readdirSync(path.join(home, "uploads")).length, before);
});

test("任务附件最多 4 个，重复 ID 去重，未知 ID 拒绝", () => {
  const ids = Object.entries(samples).map(([mimeType, bytes]) =>
    attachments.saveAttachment({ mimeType, data: encoded(bytes) }).id
  );
  assert.deepEqual(attachments.parseTaskAttachmentIds(ids), ids);
  assert.deepEqual(attachments.parseTaskAttachmentIds([ids[0], ids[0], ids[1]]), [ids[0], ids[1]]);
  assert.deepEqual(attachments.parseTaskAttachmentIds(undefined), []);
  assert.throws(() => attachments.parseTaskAttachmentIds([...ids, "att_fifth"]), /最多添加 4 份/);
  assert.throws(() => attachments.parseTaskAttachmentIds(["att_missing"]), /不存在或已被清理/);
  assert.throws(() => attachments.parseTaskAttachmentIds("att_x"), /字符串数组/);
});

test("上传文档对扩展名、签名和编码进行验证，防止伪装文档或路径逃逸", () => {
  const entry = attachments.saveAttachment({ name: "../计划.md", data: Buffer.from("第一章").toString("base64") });
  assert.equal(entry.kind, "document");
  assert.equal(entry.mimeType, "text/markdown");
  assert(!entry.name.includes("/"));
  assert.equal(attachments.requireAttachments([entry.id])[0]?.kind, "document");
  assert(!attachments.isImageAttachment(entry));
  assert.throws(() => attachments.saveAttachment({ name: "伪装.pdf", data: Buffer.from("hello").toString("base64") }), /有效的 PDF/);
  assert.throws(() => attachments.saveAttachment({ name: "旧演示.ppt", data: Buffer.from("hello").toString("base64") }), /DOC\/PPT/);
  assert.throws(() => attachments.saveAttachment({ name: "损坏.txt", data: encoded([0xff, 0x01]) }), /UTF-8/);
  assert.throws(() => attachments.saveAttachment({ name: "空字节.txt", data: Buffer.from([0xff, 0xfe, 0x00, 0x00]).toString("base64") }), /UTF-8/);
});

test("兼容带参数/空 MIME/换行的 Data URL，以及 UTF-16 BOM、GBK/GB18030 与常见纯文本格式", () => {
  const utf8 = Buffer.from("中文内容\n第二行", "utf8");
  const withCharset = attachments.saveAttachment({
    name: "notes.txt",
    mimeType: "text/plain; charset=utf-8",
    data: `data:text/plain;charset=utf-8;base64,${utf8.toString("base64").slice(0, 8)}\n${utf8.toString("base64").slice(8)}`
  });
  assert.equal(withCharset.kind, "document");
  assert.equal(withCharset.mimeType, "text/plain");

  const emptyMime = attachments.saveAttachment({
    name: "refs.bib",
    data: `data:;base64,${Buffer.from("@article{a, title={虚拟试衣}}", "utf8").toString("base64")}`
  });
  assert.equal(emptyMime.kind, "document");
  assert.equal(emptyMime.name, "refs.bib");

  // UTF-16LE BOM & UTF-16BE BOM
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("中文 UTF-16", "utf16le")]);
  assert.equal(attachments.saveAttachment({ name: "u16le.txt", data: utf16le.toString("base64") }).kind, "document");
  const utf16be = Buffer.from([0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87]); // "中文" in UTF-16BE
  assert.equal(attachments.saveAttachment({ name: "u16be.md", data: utf16be.toString("base64") }).kind, "document");

  // GB18030 / GBK Chinese CSV ("你好,123")
  const gbkCsv = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x31, 0x32, 0x33]);
  assert.equal(attachments.saveAttachment({ name: "导出.csv", data: gbkCsv.toString("base64") }).kind, "document");

  for (const name of ["data.json", "cfg.yaml", "table.tsv", "run.log", "paper.tex", "query.sql", "sub.srt"]) {
    const saved = attachments.saveAttachment({ name, data: Buffer.from("content").toString("base64") });
    assert.equal(saved.kind, "document");
  }
});

test("文件成果有独立类型并以真实 Office 字节保存，不写入模型提供的路径", () => {
  const bytes = Buffer.from([80, 75, 3, 4, 10]);
  const saved = attachments.saveDocumentArtifact(bytes, "../../审查报告", "docx");
  assert.equal(saved.kind, "artifact");
  assert(saved.name.endsWith(".docx"));
  const [row] = attachments.requireAttachments([saved.id]);
  assert.equal(path.dirname(row.filePath), path.join(home, "uploads"));
  assert.deepEqual(fs.readFileSync(row.filePath), bytes);
  assert.deepEqual(attachments.getAttachmentInfo([saved.id])?.map(file => file.id), [saved.id]);
});
