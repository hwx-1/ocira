import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentFormat, COMPOSER_ATTACHMENT_ACCEPT, extractClipboardUploadFiles, isImageAttachment, MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES, prepareComposerFiles, validateComposerFile } from "./document-attachments";
import { applyTaskEvent, emptyDetail } from "./workspace-types";

describe("桌面文档附件", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("按扩展名识别 Word、PDF 与 PPTX，不将它们送进图片能力检查", () => {
    expect(COMPOSER_ATTACHMENT_ACCEPT).toContain(".docx");
    expect(COMPOSER_ATTACHMENT_ACCEPT).toContain(".pptx");
    expect(COMPOSER_ATTACHMENT_ACCEPT).toContain(".pdf");
    expect(validateComposerFile({ name: "材料.DOCX", size: 10, type: "" })).toContain("wordprocessingml");
    expect(validateComposerFile({ name: "材料.pdf", size: 10, type: "application/octet-stream" })).toBe("application/pdf");
    expect(validateComposerFile({ name: "材料.pptx", size: 10, type: "" })).toContain("presentationml");
    expect(isImageAttachment({ name: "材料.pptx", kind: "document" })).toBe(false);
    expect(isImageAttachment({ name: "旧截图", dataURL: "data:image/png;base64,AAAA" })).toBe(true);
  });

  it("为旧 Office 格式、空文档和超限内容提供准确提示", () => {
    expect(() => validateComposerFile({ name: "旧稿.doc", type: "", size: 20 })).toThrow("另存");
    expect(() => validateComposerFile({ name: "无内容.pdf", type: "", size: 0 })).toThrow("空文件");
    expect(() => validateComposerFile({ name: "过大.pdf", type: "", size: MAX_DOCUMENT_BYTES + 1 })).toThrow("6 MiB");
    expect(validateComposerFile({ name: "截图.png", type: "image/png", size: MAX_IMAGE_BYTES })).toBe("image/png");
    expect(() => validateComposerFile({ name: "伪装.html", type: "image/svg+xml", size: 100 })).toThrow("不支持");
  });

  it("一个文件失败不会阻断其他文件；混合附件遵循同一个数量上限", async () => {
    vi.stubGlobal("FileReader", class {
      result = "";
      onload?: () => void;
      readAsDataURL() {
        this.result = "data:application/octet-stream;base64,AAAA";
        queueMicrotask(() => this.onload?.());
      }
    });
    const accepted = vi.fn();
    const upload = vi.fn(async (file) => file);
    const errors = await prepareComposerFiles([
      new File(["bad"], "bad.html"), new File(["valid"], "报告.pdf"), new File(["larger"], "second.pdf")
    ], 3, upload, accepted);
    expect(upload).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ name: "报告.pdf", kind: "document", dataURL: "data:application/pdf;base64,AAAA" }));
    expect(errors).toEqual([expect.stringContaining("不支持"), expect.stringContaining("最多")]);
  });

  it("任务文件成果的事件按真实附件元数据和轮次记录", () => {
    const artifact = { id: "att-1", name: "输出.PPTX", mimeType: "application/octet-stream", size: 256 };
    const detail = applyTaskEvent(emptyDetail(true), { type: "task.artifact_created", round: 2, artifact, seq: 8 });
    expect(detail.items).toEqual([{ kind: "artifact", round: 2, artifact }]);
    expect(attachmentFormat(artifact)).toBe("PPTX");
    expect(applyTaskEvent(detail, { type: "task.artifact_created", artifact, seq: 8 })).toBe(detail);
  });

  it("支持常见纯文本/数据格式，且从富文本剪贴板粘贴时不误吞文字", () => {
    expect(validateComposerFile({ name: "refs.bib", size: 100, type: "" })).toBe("application/x-bibtex");
    expect(validateComposerFile({ name: "config.yaml", size: 100, type: "" })).toBe("application/yaml");
    expect(validateComposerFile({ name: "records.json", size: 100, type: "" })).toBe("application/json");
    expect(validateComposerFile({ name: "table.tsv", size: 100, type: "" })).toBe("text/tab-separated-values");
    expect(validateComposerFile({ name: "server.log", size: 100, type: "" })).toBe("text/plain");

    const image = new File(["png"], "image.png", { type: "image/png" });
    const pdf = new File(["pdf"], "paper.pdf", { type: "application/pdf" });

    // Rich text copy (macOS Word/WPS/Excel/WeChat): image.png + actual text -> keep text paste.
    expect(extractClipboardUploadFiles({
      files: [image],
      getData: (type) => (type === "text/plain" ? "三维建模技术在虚拟试衣中的应用" : "")
    })).toEqual([]);

    // Screenshot paste (no text/plain) -> attach image.
    expect(extractClipboardUploadFiles({
      files: [image],
      getData: () => ""
    })).toEqual([image]);

    // Finder image copy (text/plain equals filename) -> attach image.
    expect(extractClipboardUploadFiles({
      files: [image],
      getData: (type) => (type === "text/plain" ? "image.png" : "")
    })).toEqual([image]);

    // Finder document copy -> attach document.
    expect(extractClipboardUploadFiles({
      files: [pdf],
      getData: (type) => (type === "text/plain" ? "paper.pdf" : "")
    })).toEqual([pdf]);
  });
});
