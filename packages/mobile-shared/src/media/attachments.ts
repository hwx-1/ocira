import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import type { AttachmentInfo } from "../lib/types";

export const MAX_IMAGE_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface PickedImage {
  localId: string;
  uri: string;
  name: string;
  mimeType: "image/jpeg";
  base64: string;
  size: number;
  uploadState: "pending" | "uploading" | "uploaded" | "failed";
  attachment?: AttachmentInfo;
  error?: string;
}

export function imageBytesFromBase64(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

// AndroidX PickVisualMedia grants access to selected URIs only. Asking for
// READ/WRITE_EXTERNAL_STORAGE first would block selection on Android 10–12.
export async function photoPickerPermission() {
  if (Platform.OS === "android") return { granted: true, canAskAgain: true };
  return ImagePicker.requestMediaLibraryPermissionsAsync();
}

/** 相册图片统一转 JPEG；宿主现有视觉通道支持 PNG/JPEG/WebP/GIF。 */
export async function pickTaskImages(existingCount: number): Promise<PickedImage[]> {
  const remaining = Math.max(0, MAX_IMAGE_ATTACHMENTS - existingCount);
  if (remaining === 0) throw new Error(`一次最多添加 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
  const permission = await photoPickerPermission();
  if (!permission.granted) throw new Error("需要相册权限才能添加图片，也可以在系统设置中稍后开启");
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: true,
    selectionLimit: remaining,
    quality: 0.86,
    base64: true,
    exif: false
  });
  if (result.canceled) return [];
  return result.assets.slice(0, remaining).map((asset, index) => {
    const base64 = asset.base64 ?? "";
    const size = imageBytesFromBase64(base64);
    const name = asset.fileName?.replace(/\.[^.]+$/, ".jpg") || `图片-${Date.now()}-${index + 1}.jpg`;
    if (!base64) {
      return {
        localId: `pick-${Date.now()}-${index}`,
        uri: asset.uri,
        name,
        mimeType: "image/jpeg",
        base64,
        size,
        uploadState: "failed",
        error: "无法读取图片内容，请重试"
      };
    }
    if (size > MAX_IMAGE_BYTES) {
      return {
        localId: `pick-${Date.now()}-${index}`,
        uri: asset.uri,
        name,
        mimeType: "image/jpeg",
        base64: "",
        size,
        uploadState: "failed",
        error: "图片超过 8 MiB，请选择较小的图片"
      };
    }
    return {
      localId: `pick-${Date.now()}-${index}`,
      uri: asset.uri,
      name,
      mimeType: "image/jpeg",
      base64,
      size,
      uploadState: "pending"
    };
  });
}

/** 派发前一次性上传所有未上传图片；任何失败都阻止创建任务，避免附件静默丢失。 */
export async function ensureUploadedImages(
  images: PickedImage[],
  upload: (image: { name: string; mimeType: string; data: string }) => Promise<AttachmentInfo>,
  onUploaded?: (localId: string, attachment: AttachmentInfo) => void
): Promise<string[]> {
  const ids: string[] = [];
  for (const image of images) {
    if (image.error || !image.base64) throw new Error(image.error || "图片尚未读取完成，请重新选择");
    if (image.uploadState === "uploaded" && image.attachment) {
      ids.push(image.attachment.id);
      continue;
    }
    const attachment = await upload({ name: image.name, mimeType: image.mimeType, data: image.base64 });
    onUploaded?.(image.localId, attachment);
    ids.push(attachment.id);
  }
  return ids;
}
