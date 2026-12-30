import { describe, expect, it } from "vitest";
import {
  GROUP_ATTACHMENT_ERROR_MESSAGES,
  GROUP_IMAGE_LIMITS,
  GroupAttachmentError,
  buildGroupImageRecognition,
  buildGroupMessageMediaMeta,
  checkGroupSendMedia,
  groupMessageAttachmentIds,
  groupMessageImageCount,
  normalizeGroupMessageMedia,
  pickGroupImageAttachments,
  toGroupImageAttachment,
  validateGroupSendMedia
} from "./group-attachments.js";
import { commandContracts } from "./command-contracts.js";

const png = (seed = "A") => `data:image/png;base64,iVBORw0KGgoAAAANSUhEUg${seed}`;

const attachment = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: `${id}.png`, mimeType: "image/png", size: 1024, createdAt: 1, kind: "image" as const, ...overrides
});

describe("group image message protocol", () => {
  it("accepts text plus ordered multi-image attachments", () => {
    const media = validateGroupSendMedia({
      content: "  看这三张截图  ",
      attachmentIds: ["att_3", "att_1", "att_2"]
    });
    expect(media).toEqual({
      text: "看这三张截图",
      attachmentIds: ["att_3", "att_1", "att_2"],
      images: [],
      imageCount: 3
    });
  });

  it("keeps legacy single/multi inline images and rejects unsupported types", () => {
    const legacy = validateGroupSendMedia({ images: [png("1"), png("2")] });
    expect(legacy.text).toBe("");
    expect(legacy.imageCount).toBe(2);
    expect(() => validateGroupSendMedia({ images: ["data:image/svg+xml;base64,PHN2Zz4="] }))
      .toThrowError(GroupAttachmentError);
    try {
      validateGroupSendMedia({ images: ["data:image/svg+xml;base64,PHN2Zz4="] });
    } catch (err) {
      expect((err as GroupAttachmentError).code).toBe("unsupported_image_type");
    }
    expect(() => validateGroupSendMedia({ images: ["not-a-data-url"] })).toThrow("图片数据不是有效的 Base64 dataURL");
  });

  it("counts attachmentIds and images together against the per-message limit", () => {
    const max = GROUP_IMAGE_LIMITS.maxImagesPerMessage;
    expect(max).toBe(4);
    expect(() => validateGroupSendMedia({
      content: "text", attachmentIds: ["a", "b"], images: [png("1"), png("2"), png("3")]
    })).toThrow(`每条消息最多 ${max} 张图片`);
    expect(validateGroupSendMedia({ content: "text", attachmentIds: ["a", "b", "c"], images: [png("1")] }).imageCount).toBe(4);
  });

  it("de-duplicates ids without changing order and rejects malformed ids", () => {
    expect(validateGroupSendMedia({ content: "x", attachmentIds: ["a", " b ", "a"] }).attachmentIds).toEqual(["a", "b"]);
    expect(() => validateGroupSendMedia({ content: "x", attachmentIds: [""] })).toThrow("附件 ID 非法");
    expect(() => validateGroupSendMedia({ content: "x", attachmentIds: [42 as unknown as string] })).toThrow("附件 ID 非法");
  });

  it("requires text or at least one image, and rejects non-string content", () => {
    expect(() => validateGroupSendMedia({ content: "   " })).toThrow("消息内容不能为空：请输入文字或至少附上一张图片");
    expect(() => validateGroupSendMedia({ content: 1 as unknown as string })).toThrow("消息文本格式非法");
    expect(validateGroupSendMedia({ content: "", attachmentIds: ["a"] }).imageCount).toBe(1);
  });

  it("enforces the per-image byte ceiling on inline data before upload", () => {
    const huge = `data:image/png;base64,${"A".repeat(Math.ceil((GROUP_IMAGE_LIMITS.maxImageBytes + 1) / 3) * 4)}`;
    try {
      validateGroupSendMedia({ images: [huge] });
      throw new Error("expected rejection");
    } catch (err) {
      expect((err as GroupAttachmentError).code).toBe("image_too_large");
    }
  });

  it("exposes non-throwing checks with stable codes and messages", () => {
    expect(checkGroupSendMedia({ content: "" })).toEqual({
      ok: false, error: { code: "empty_message", message: GROUP_ATTACHMENT_ERROR_MESSAGES.empty_message }
    });
    const ok = checkGroupSendMedia({ images: [png()] });
    expect(ok.ok).toBe(true);
  });

  it("projects attachment records in order and drops non-image entries", () => {
    const picked = pickGroupImageAttachments([
      attachment("att_1"),
      { id: "doc", name: "a.pdf", mimeType: "application/pdf", size: 10, createdAt: 1 },
      attachment("att_2", { mimeType: "image/jpeg" }),
      null
    ]);
    expect(picked.map(item => item.id)).toEqual(["att_1", "att_2"]);
    expect(picked.every(item => item.kind === "image")).toBe(true);
    expect(toGroupImageAttachment(attachment("x", { mimeType: "image/svg+xml" }))).toBeNull();
    expect(toGroupImageAttachment(attachment("y", { size: GROUP_IMAGE_LIMITS.maxImageBytes + 1 }))).toBeNull();
  });

  it("keeps history compatibility: plain text, legacy inline images and new attachments", () => {
    expect(normalizeGroupMessageMedia({ content: "纯文本" })).toEqual({ text: "纯文本", attachments: [], images: [] });
    const legacy = normalizeGroupMessageMedia({ content: "", images: [png("1")] });
    expect(legacy.images).toHaveLength(1);
    expect(groupMessageImageCount({ content: "", images: [png("1")] })).toBe(1);

    const fromMeta = normalizeGroupMessageMedia({ content: "hi", meta: { attachments: [attachment("att_1")] } });
    expect(fromMeta.attachments.map(item => item.id)).toEqual(["att_1"]);
    expect(groupMessageAttachmentIds({ content: "hi", meta: { attachments: [attachment("att_1")] } })).toEqual(["att_1"]);

    // 脏数据不抛错，只丢弃无法识别的条目
    const dirty = normalizeGroupMessageMedia({ content: "x", attachments: [{ id: "" }, "bad", attachment("ok")], images: ["not-a-url"] });
    expect(dirty.attachments.map(item => item.id)).toEqual(["ok"]);
    expect(dirty.images).toEqual([]);
  });

  it("builds media meta only when images exist and preserves order", () => {
    expect(buildGroupMessageMediaMeta({})).toBeUndefined();
    expect(buildGroupMessageMediaMeta({ images: ["nope"] })).toBeUndefined();
    const meta = buildGroupMessageMediaMeta({ attachments: [attachment("att_b"), attachment("att_a")], images: [png("z")] });
    expect(meta?.attachments?.map(item => item.id)).toEqual(["att_b", "att_a"]);
    expect(meta?.images).toHaveLength(1);
  });

  it("records recognition results bound to ordered attachment ids", () => {
    const skipped = buildGroupImageRecognition({ status: "skipped", attachmentIds: ["att_1", "att_2"], at: 5 });
    expect(skipped).toMatchObject({ status: "skipped", attachmentIds: ["att_1", "att_2"], summary: "", at: 5 });
    const failed = buildGroupImageRecognition({
      status: "failed", attachmentIds: ["att_1"], error: { code: "vision_unavailable", message: "无视觉通道" }
    });
    expect(failed.error?.code).toBe("vision_unavailable");
  });

  it("accepts the new fields through the group.send command contract", () => {
    const input = commandContracts["group.send"].input;
    expect(input.safeParse({ groupId: "g", content: "", attachmentIds: ["a", "b"] }).success).toBe(true);
    expect(input.safeParse({ groupId: "g", content: "x", images: [png("1")] }).success).toBe(true);
    expect(input.safeParse({ groupId: "g", content: "x", attachmentIds: ["a", "b", "c"], images: [png("1")] }).success).toBe(true);
    expect(input.safeParse({ groupId: "g", content: "x", attachmentIds: ["a", "b"], images: [png("1"), png("2"), png("3")] }).success).toBe(false);
    expect(input.safeParse({ groupId: "g", content: "x", attachmentIds: ["a", "b", "c", "d", "e"] }).success).toBe(false);
  });
});
