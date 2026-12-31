import { describe, expect, it } from "vitest";
import { GROUP_ATTACHMENT_ERROR_MESSAGES, GROUP_IMAGE_LIMITS } from "@myagent/protocol-sdk";
import {
  enqueueGroupImageFiles,
  extractClipboardImageFiles,
  getGroupComposerSubmitState,
  groupMessageReplySnippet,
  patchGroupImageItem,
  removeGroupImageItem,
  uploadedGroupAttachmentIds,
  validateGroupImageFile,
  type GroupImageQueueItem
} from "./group-image-queue";

function makeFile(name: string, type: string, size = 1024): File {
  const bytes = new Uint8Array(Math.min(size, 16));
  const file = new File([bytes], name, { type });
  if (size !== bytes.byteLength) {
    Object.defineProperty(file, "size", { value: size });
  }
  return file;
}

describe("group-image-queue", () => {
  it("extracts pasted screenshot and image files without interfering with plain text paste", () => {
    const plainTextClipboard = {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      files: []
    };
    expect(extractClipboardImageFiles(plainTextClipboard)).toEqual([]);

    const unnamedScreenshot = makeFile("", "image/png", 2048);
    const screenshotClipboard = {
      items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedScreenshot }],
      files: [unnamedScreenshot]
    };
    const extracted = extractClipboardImageFiles(screenshotClipboard);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.name).toMatch(/^clipboard-image-1\.png$/);
    expect(extracted[0]?.type).toBe("image/png");

    const imgA = makeFile("a.webp", "image/webp", 512);
    const imgB = makeFile("b.jpg", "image/jpeg", 768);
    const fallbackClipboard = {
      items: [],
      files: [imgA, makeFile("note.txt", "text/plain", 100), imgB]
    };
    expect(extractClipboardImageFiles(fallbackClipboard).map((f) => f.name)).toEqual(["a.webp", "b.jpg"]);

    const richTextClipboard = {
      items: [{ kind: "file", type: "image/png", getAsFile: () => makeFile("image.png", "image/png", 512) }],
      files: [makeFile("image.png", "image/png", 512)],
      getData: (type: string) => (type === "text/plain" ? "这是一段从 Word 复制的正文" : "")
    };
    expect(extractClipboardImageFiles(richTextClipboard)).toEqual([]);
  });

  it("validates image mime types, empty files, and 8 MiB size limit", () => {
    expect(validateGroupImageFile(makeFile("ok.png", "image/png", 100))).toEqual({ ok: true, mimeType: "image/png" });
    expect(validateGroupImageFile(makeFile("fallback.jpg", "", 100))).toEqual({ ok: true, mimeType: "image/jpeg" });

    const svg = validateGroupImageFile(makeFile("icon.svg", "image/svg+xml", 100));
    expect(svg.ok).toBe(false);
    if (!svg.ok) expect(svg.error).toContain(GROUP_ATTACHMENT_ERROR_MESSAGES.unsupported_image_type);

    const empty = validateGroupImageFile(makeFile("empty.png", "image/png", 0));
    expect(empty.ok).toBe(false);

    const tooLarge = validateGroupImageFile(makeFile("huge.png", "image/png", GROUP_IMAGE_LIMITS.maxImageBytes + 1));
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error).toContain(GROUP_ATTACHMENT_ERROR_MESSAGES.image_too_large);
  });

  it("supports multi-select, incremental append, preserves order, and enforces max 4 images", () => {
    let seq = 0;
    const nextId = () => `local_${++seq}`;

    const first = enqueueGroupImageFiles(
      [],
      [makeFile("1.png", "image/png", 100), makeFile("bad.pdf", "application/pdf", 100), makeFile("2.webp", "image/webp", 200)],
      nextId
    );
    expect(first.queue.map((i) => i.name)).toEqual(["1.png", "2.webp"]);
    expect(first.added).toHaveLength(2);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toContain(GROUP_ATTACHMENT_ERROR_MESSAGES.unsupported_image_type);

    const second = enqueueGroupImageFiles(
      first.queue,
      [
        makeFile("3.gif", "image/gif", 300),
        makeFile("4.jpg", "image/jpeg", 400),
        makeFile("5.png", "image/png", 500)
      ],
      nextId
    );
    expect(second.queue.map((i) => i.name)).toEqual(["1.png", "2.webp", "3.gif", "4.jpg"]);
    expect(second.added.map((i) => i.name)).toEqual(["3.gif", "4.jpg"]);
    expect(second.errors).toEqual([GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images]);
  });

  it("computes submit state for text-only, image-only, mixed, uploading, and failed items while preserving order", () => {
    const mkUploaded = (localId: string, attId: string, name: string): GroupImageQueueItem => ({
      localId,
      name,
      mimeType: "image/png",
      size: 128,
      status: "uploaded",
      progress: 100,
      previewUrl: "data:image/png;base64,AAAA",
      attachment: { id: attId, name, mimeType: "image/png", size: 128, createdAt: 1, kind: "image" }
    });

    expect(getGroupComposerSubmitState({ text: "   ", queue: [] }).canSend).toBe(false);
    expect(getGroupComposerSubmitState({ text: "你好", queue: [] }).canSend).toBe(true);

    const queue = [mkUploaded("l1", "att_second", "1.png"), mkUploaded("l2", "att_first", "2.png")];
    const imageOnly = getGroupComposerSubmitState({ text: "", queue });
    expect(imageOnly.canSend).toBe(true);
    expect(imageOnly.attachmentIds).toEqual(["att_second", "att_first"]);
    expect(uploadedGroupAttachmentIds(queue)).toEqual(["att_second", "att_first"]);

    const mixed = getGroupComposerSubmitState({ text: "请对比这两张截图", queue });
    expect(mixed.canSend).toBe(true);
    expect(mixed.attachmentIds).toEqual(["att_second", "att_first"]);

    const withUploading = patchGroupImageItem(queue, "l2", { status: "uploading", progress: 65, attachment: undefined });
    const uploadingState = getGroupComposerSubmitState({ text: "图还在传", queue: withUploading });
    expect(uploadingState.canSend).toBe(false);
    expect(uploadingState.uploadingCount).toBe(1);
    expect(uploadingState.disabledReason).toContain("正在上传");

    const withError = patchGroupImageItem(queue, "l2", { status: "error", progress: 0, attachment: undefined, error: "网络断开" });
    const errorState = getGroupComposerSubmitState({ text: "图失败了", queue: withError });
    expect(errorState.canSend).toBe(false);
    expect(errorState.failedCount).toBe(1);
    expect(errorState.disabledReason).toContain("上传失败");

    const afterRemove = removeGroupImageItem(withError, "l2");
    const recovered = getGroupComposerSubmitState({ text: "", queue: afterRemove });
    expect(recovered.canSend).toBe(true);
    expect(recovered.attachmentIds).toEqual(["att_second"]);
  });

  it("formats reply snippets for image-only and mixed messages", () => {
    const att = { id: "att_1", name: "a.png", mimeType: "image/png", size: 10, createdAt: 1, kind: "image" as const };
    expect(groupMessageReplySnippet({ content: "", attachments: [att] })).toBe("[图片]");
    expect(groupMessageReplySnippet({ content: "", attachments: [att, { ...att, id: "att_2" }] })).toBe("[2 张图片]");
    expect(groupMessageReplySnippet({ content: "请看这里", attachments: [att] })).toBe("[图片] 请看这里");
    expect(groupMessageReplySnippet({ content: "纯文本消息" })).toBe("纯文本消息");
  });
});
