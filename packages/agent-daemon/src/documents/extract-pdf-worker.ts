import { parentPort } from "node:worker_threads";
import { getDocument } from "unpdf/pdfjs";

interface PdfInput { bytes: Uint8Array; maxText: number; truncationNote: string }

async function readPdf({ bytes, maxText, truncationNote }: PdfInput): Promise<string> {
  const task = getDocument({
    data: bytes,
    enableXfa: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    maxImageSize: 4_194_304,
    // Real-world PDFs (CNKI, WPS, Word, Chrome Print-to-PDF) frequently carry non-fatal
    // xref/font warnings that stopAtErrors:true aborts on unnecessarily.
    stopAtErrors: false,
    verbosity: 0
  });
  try {
    const document = await task.promise;
    if (document.numPages > 200) throw new Error("PDF 超过 200 页，请拆分后重试。");
    const pages: string[] = [];
    let length = 0;
    let truncated = false;
    for (let index = 1; index <= document.numPages; index++) {
      const page = await document.getPage(index);
      const stream = page.streamTextContent().getReader();
      const parts: string[] = [];
      const pageLabel = "[第 " + index + " 页]\n";
      let pageLength = 0;
      try {
        for (;;) {
          const { value, done } = await stream.read();
          if (done) break;
          for (const item of value.items) {
            if (!("str" in item)) continue;
            const remaining = maxText - length - pageLabel.length - pageLength - 2;
            if (item.str.length > remaining) truncated = true;
            if (remaining > 0) {
              const piece = item.str.slice(0, remaining);
              const prev = parts.at(-1) ?? "";
              if (piece && prev && !/\s$/.test(prev) && !/^\s/.test(piece)
                && /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(piece)
                && remaining > piece.length) {
                parts.push(" ");
                pageLength++;
              }
              parts.push(piece);
              pageLength += piece.length;
              if (item.hasEOL && maxText - length - pageLabel.length - pageLength - 2 > 0) {
                parts.push("\n");
                pageLength++;
              }
            }
            if (truncated) break;
          }
          if (truncated) break;
        }
      } finally {
        if (truncated) await stream.cancel().catch(() => undefined);
        stream.releaseLock();
        page.cleanup();
      }
      const text = parts.join("").trim();
      if (text) {
        pages.push(pageLabel + text);
        length += pageLabel.length + text.length + 2;
      }
      if (truncated) break;
    }
    if (!pages.length) throw new Error("PDF 中没有可提取的文字；如果是扫描件，请先做 OCR 后重新上传。");
    return pages.join("\n\n") + (truncated ? truncationNote : "");
  } catch (error) {
    if (error instanceof Error && error.name === "PasswordException") {
      throw new Error("PDF 已加密，请先解密或导出不需要密码的副本。");
    }
    if (error instanceof Error && error.name === "InvalidPDFException") {
      throw new Error("PDF 结构损坏或格式无效，请重新导出后重试。");
    }
    if (error instanceof Error && /^(?:PDF 超过|PDF 中没有)/.test(error.message)) throw error;
    throw new Error("无法读取 PDF 文字，请重新导出文件后重试。");
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

async function processRequest(input: PdfInput, send: (value: { text?: string; error?: string }) => void) {
  try {
    send({ text: await readPdf(input) });
  } catch (error) {
    send({ error: error instanceof Error ? error.message : "无法解析 PDF。" });
  }
}

if (parentPort) {
  const port = parentPort;
  port.once("message", (input: PdfInput) => { void processRequest(input, (data) => port.postMessage(data)); });
} else {
  // Standalone Bun Web Worker; worker data comes only from extractDocument.
  const scope = globalThis as unknown as {
    addEventListener(name: "message", listener: (event: { data: PdfInput }) => void, options: { once: boolean }): void;
    postMessage(data: unknown): void;
  };
  scope.addEventListener("message", (event) => {
    void processRequest(event.data, (data) => scope.postMessage(data));
  }, { once: true });
}
