import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GROUP_ATTACHMENT_ERROR_MESSAGES } from "@myagent/protocol-sdk";
import { GroupAttachmentQueue } from "./GroupAttachmentQueue";
import { GroupComposerActions } from "./GroupComposerActions";
import { GroupMessageImages } from "./GroupMessageImages";
import type { GroupImageQueueItem } from "../../lib/group-image-queue";

const noop = () => {};

describe("GroupAttachmentQueue", () => {
  it("renders nothing when queue is empty and there is no notice", () => {
    expect(renderToStaticMarkup(<GroupAttachmentQueue items={[]} onRemove={noop} onRetry={noop} />)).toBe("");
  });

  it("renders thumbnails in order with progress bar, retry button on failure, remove buttons, and limit alert", () => {
    const items: GroupImageQueueItem[] = [
      {
        localId: "q1",
        name: "first.png",
        mimeType: "image/png",
        size: 2048,
        status: "uploaded",
        progress: 100,
        previewUrl: "data:image/png;base64,AAA",
        attachment: { id: "att_1", name: "first.png", mimeType: "image/png", size: 2048, createdAt: 1, kind: "image" }
      },
      {
        localId: "q2",
        name: "second.png",
        mimeType: "image/png",
        size: 4096,
        status: "uploading",
        progress: 60,
        previewUrl: "data:image/png;base64,BBB"
      },
      {
        localId: "q3",
        name: "third.png",
        mimeType: "image/png",
        size: 1024,
        status: "error",
        progress: 0,
        previewUrl: "data:image/png;base64,CCC",
        error: "上传超时"
      }
    ];

    const html = renderToStaticMarkup(
      <GroupAttachmentQueue
        items={items}
        notice={GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images}
        onRemove={noop}
        onRetry={noop}
        onDismissNotice={noop}
      />
    );

    expect(html).toContain("已选 3/4 张图片");
    expect(html).toContain("正在上传 1 张");
    expect(html).toContain("1 张上传失败");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="60"');
    expect(html).toContain('aria-label="重试上传 third.png"');
    expect(html).toContain('aria-label="移除图片 first.png"');
    expect(html).toContain('aria-label="移除图片 second.png"');
    expect(html).toContain('aria-label="移除图片 third.png"');
    expect(html).toContain('role="alert"');
    expect(html).toContain(GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images);
    expect(html.indexOf("first.png")).toBeLessThan(html.indexOf("second.png"));
    expect(html.indexOf("second.png")).toBeLessThan(html.indexOf("third.png"));
  });
});

describe("GroupMessageImages", () => {
  it("renders attachments in exact order with preview, loading, missing fallback, inline images, and recognition notice", () => {
    const html = renderToStaticMarkup(
      <GroupMessageImages
        message={{
          content: "",
          attachments: [
            { id: "att_a", name: "a.png", mimeType: "image/png", size: 100, createdAt: 1, kind: "image" },
            { id: "att_b", name: "b.png", mimeType: "image/png", size: 100, createdAt: 2, kind: "image" },
            { id: "att_c", name: "c.png", mimeType: "image/png", size: 100, createdAt: 3, kind: "image" }
          ],
          images: ["data:image/jpeg;base64,DDDD"],
          meta: {
            imageRecognition: {
              status: "skipped",
              attachmentIds: ["att_a", "att_b", "att_c"],
              summary: "",
              error: { code: "vision_unavailable", message: "当前模型不支持视觉识别" },
              at: 10
            }
          }
        }}
        previewsOverride={{
          att_a: { id: "att_a", name: "a.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
          att_b: { id: "att_b", name: "b.png", mimeType: "image/png" }
        }}
      />
    );

    expect(html).toContain("消息包含 4 张图片");
    expect(html).toContain('alt="a.png"');
    expect(html).toContain("b.png");
    expect(html).toContain("加载中…");
    expect(html).toContain("data:image/jpeg;base64,DDDD");
    expect(html).toContain("当前模型不支持视觉识别");
    expect(html.indexOf("a.png")).toBeLessThan(html.indexOf("b.png"));
    expect(html.indexOf("b.png")).toBeLessThan(html.indexOf("加载中…"));
  });
});

describe("GroupComposerActions image controls", () => {
  it("disables image picker at max count and exposes sendDisabledReason on send button", () => {
    const html = renderToStaticMarkup(
      <GroupComposerActions
        task={false}
        coordinator={false}
        automatic={true}
        saving={false}
        canMention={true}
        canPick={false}
        picking={false}
        selected={0}
        busy={false}
        disabled={false}
        empty={false}
        sendDisabledReason="还有 1 张图片正在上传，请稍候"
        imageCount={4}
        imageMax={4}
        uploadingImages={true}
        permissions={null}
        onAttachImages={noop}
        onMode={noop}
        onAuto={noop}
        onPick={noop}
        onInsert={noop}
        onSend={noop}
      />
    );

    expect(html).toContain('aria-label="添加图片（已选 4/4 张）"');
    expect(html).toContain(GROUP_ATTACHMENT_ERROR_MESSAGES.too_many_images);
    expect(html).toContain('title="还有 1 张图片正在上传，请稍候"');
    expect(html).toMatch(/class="gc-send"[^>]*disabled=""/);
  });
});
