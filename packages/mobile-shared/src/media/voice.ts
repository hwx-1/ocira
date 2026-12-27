import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { showPermissionNotice } from "./permission-notice";
import { Platform } from "react-native";
import { copyPickedDocuments, readPickedDocument } from "@/media/picked-document";
import { imageBytesFromBase64, photoPickerPermission, type PickedImage } from "./attachments";
import type { CloudApi } from "../network/cloud-api";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CHAT_IMAGES = 4;
const MAX_CHAT_FILES = 4;

export interface PickedFile {
  localId: string;
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  textContent?: string;
}

let imageSeq = 0;
let fileSeq = 0;

const TEXT_EXT_RE = /\.(txt|md|markdown|json|jsonl|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|css|scss|less|html|htm|xml|yaml|yml|toml|ini|cfg|conf|env|csv|tsv|sql|sh|bash|zsh|log|dockerfile|gitignore)$/i;

function isReadableTextFile(name: string, mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("text/")) return true;
  if (lower.includes("json") || lower.includes("xml") || lower.includes("javascript") || lower.includes("yaml")) {
    return true;
  }
  return TEXT_EXT_RE.test(name);
}

function toPickedImage(asset: ImagePicker.ImagePickerAsset): PickedImage | null {
  if (!asset.base64) return null;
  const size = imageBytesFromBase64(asset.base64);
  if (size > MAX_IMAGE_BYTES) return null;
  imageSeq += 1;
  return {
    localId: `chat-img-${Date.now()}-${imageSeq}`,
    uri: asset.uri,
    name: Platform.OS === "android"
      ? (asset.fileName?.replace(/\.[^.]+$/, "") || `photo-${imageSeq}`) + ".jpg"
      : asset.fileName ?? `photo-${imageSeq}.jpg`,
    mimeType: "image/jpeg",
    base64: asset.base64,
    size,
    uploadState: "pending"
  };
}

/** 从相册选择图片（支持多选，自动压缩为 JPEG base64） */
export async function pickImagesFromLibrary(existingCount: number): Promise<PickedImage[]> {
  const remaining = Math.max(0, MAX_CHAT_IMAGES - existingCount);
  if (remaining === 0) throw new Error(`单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片`);

  const permission = await photoPickerPermission();
  if (!permission.granted) {
    if (!permission.canAskAgain) {
      showPermissionNotice("photos");
      return [];
    }
    throw new Error("需要相册权限才能选择图片");
  }

  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: true,
    selectionLimit: remaining,
    quality: 0.72,
    base64: true
  });
  if (result.canceled) return [];
  const picked = result.assets.slice(0, remaining).map(toPickedImage).filter((item): item is PickedImage => item !== null);
  if (Platform.OS === "android" && picked.length < Math.min(remaining, result.assets.length)) {
    throw new Error("所选图片含超过 8 MiB 或无法读取的文件，本次未添加，请重新选择");
  }
  if (picked.length === 0 && result.assets.length > 0) {
    throw new Error("图片体积超过 8MB 上限或无法读取");
  }
  return picked;
}

/** 调起相机拍照（自动压缩为 JPEG base64） */
export async function captureImageFromCamera(existingCount: number): Promise<PickedImage | null> {
  if (existingCount >= MAX_CHAT_IMAGES) throw new Error(`单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片`);
  const permission = await ImagePicker.requestCameraPermissionsAsync();
  if (!permission.granted) {
    if (!permission.canAskAgain) {
      showPermissionNotice("camera");
      return null;
    }
    throw new Error("需要相机权限才能拍照");
  }

  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ["images"],
    quality: 0.72,
    base64: true
  }).catch((error: unknown): never => {
    if (Platform.OS !== "android") throw error;
    const code = (error as { code?: string } | null)?.code;
    if (code === "ERR_MISSING_ACTIVITY_TO_HANDLE_INTENT") {
      throw new Error("未找到可用相机，请启用系统相机或从相册选择图片");
    }
    if (code === "ERR_USER_REJECTED_PERMISSIONS") {
      throw new Error(Number(Platform.Version) < 29
        ? "当前系统拍照需要相机与存储权限，也可以直接从相册选择"
        : "未能打开相机，请在系统设置中检查相机权限或从相册选择");
    }
    throw new Error("未能读取拍摄结果，请重试或从相册选择图片");
  });
  if (result.canceled || !result.assets[0]) return null;
  const picked = toPickedImage(result.assets[0]);
  if (!picked) throw new Error("拍摄的图片过大或无法读取");
  return picked;
}

/** 从系统文件选择器选择文件（支持多选，文本/代码文件自动读取内容供模型分析） */
export async function pickFilesFromDevice(existingCount: number): Promise<PickedFile[]> {
  const remaining = Math.max(0, MAX_CHAT_FILES - existingCount);
  if (remaining === 0) throw new Error(`单条消息最多附加 ${MAX_CHAT_FILES} 个文件`);

  const result = await DocumentPicker.getDocumentAsync({
    type: "*/*",
    copyToCacheDirectory: copyPickedDocuments,
    multiple: remaining > 1
  });
  if (result.canceled || !result.assets?.length) return [];

  if (Platform.OS === "android" && result.assets.length > remaining) {
    throw new Error(`还能选择 ${remaining} 个文件，本次未添加，请重新选择`);
  }
  const picked: PickedFile[] = [];
  for (const asset of result.assets.slice(0, remaining)) {
    const mimeType = asset.mimeType || "application/octet-stream";
    const { size, textContent } = await readPickedDocument(asset, isReadableTextFile(asset.name, mimeType));
    fileSeq += 1;
    picked.push({
      localId: `chat-file-${Date.now()}-${fileSeq}`,
      uri: asset.uri,
      name: asset.name || `file-${fileSeq}`,
      mimeType,
      size,
      textContent
    });
  }
  return picked;
}

/**
 * 语音转文字智能路由：
 * 1. 若桌面端在线，优先走桌面端 `voice.transcribe`（优先使用本机离线 Whisper，零云端成本）；
 * 2. 桌面离线或桌面通道不可用时，自动回落到云网关 `POST /v1/ai/audio/transcriptions`。
 */
export async function transcribeVoiceSmart(params: {
  audioBase64: string;
  mimeType?: string;
  language?: string;
  peerOnline: boolean;
  desktopRequest: <T>(method: string, body?: Record<string, unknown>) => Promise<T>;
  cloudApi: CloudApi;
}): Promise<{ text: string; via: string }> {
  if (params.peerOnline) {
    try {
      const res = await params.desktopRequest<{ text: string; via: string }>("voice.transcribe", {
        audioBase64: params.audioBase64,
        mimeType: params.mimeType,
        language: params.language
      });
      if (res.text?.trim()) return res;
    } catch {
      // 桌面未配置语音通道时自动降级到云端转写
    }
  }
  return await params.cloudApi.transcribeAudio({
    audioBase64: params.audioBase64,
    mimeType: params.mimeType,
    language: params.language
  });
}
