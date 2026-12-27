export type DesktopChatPart =
  | { type: "text"; text: string }
  | { type: "image"; image: string };

interface DesktopImage {
  name: string;
  mimeType: string;
  base64: string;
  uploadState: string;
}

/** The relay caps encrypted WebSocket messages at 16 MiB. Base64 wrapping the
 * encrypted frame adds ~33%; allow at most 11 MiB of JSON before encryption. */
const MAX_DESKTOP_CHAT_JSON_BYTES = 11 * 1024 * 1024;

export function buildDesktopChatParams(
  prompt: string,
  images: readonly DesktopImage[],
  options: { sessionId?: string | null; projectPath?: string } = {}
) {
  const { sessionId, projectPath } = options;
  const text = prompt || "请查看图片";
  let content: string | DesktopChatPart[] = text;
  if (images.length) {
    let encodedLength = 0;
    for (const image of images) {
      if (!image.base64 || image.uploadState === "failed") {
        throw new Error(`无法发送「${image.name}」，请移除后重新选择图片`);
      }
      encodedLength += image.base64.length;
      if (encodedLength > MAX_DESKTOP_CHAT_JSON_BYTES) {
        throw new Error("附带的图片总量过大，请减少图片数量或选择较小的图片");
      }
    }
    content = [
      { type: "text", text },
      ...images.map((image): DesktopChatPart => ({
        type: "image", image: `data:${image.mimeType};base64,${image.base64}`
      }))
    ];
  }
  const params = {
    messages: [{ role: "user" as const, content }],
    ...(sessionId ? { sessionId } : {}),
    ...(projectPath ? { projectPath } : {})
  };
  // Most of the serialized message is ASCII base64. Count UTF-8 without a
  // second large byte buffer; non-BMP code points occupy four bytes.
  const serialized = JSON.stringify(params);
  let bytes = serialized.length;
  for (let i = 0; i < serialized.length && bytes <= MAX_DESKTOP_CHAT_JSON_BYTES; i++) {
    const unit = serialized.charCodeAt(i);
    if (unit < 0x80) continue;
    bytes += unit < 0x800 ? 1 : 2;
    if (unit >= 0xd800 && unit <= 0xdbff && serialized.charCodeAt(i + 1) >= 0xdc00
      && serialized.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 1;
      i++;
    }
  }
  if (bytes > MAX_DESKTOP_CHAT_JSON_BYTES) {
    throw new Error("消息或图片总量过大，请缩减内容后重试");
  }
  return params;
}
