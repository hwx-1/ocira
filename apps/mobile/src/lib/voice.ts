import * as ImagePicker from "expo-image-picker";
import { Alert, Linking } from "react-native";
import type { PickedImage } from "./attachments";
import type { CloudApi } from "./cloud-api";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CHAT_IMAGES = 4;

let imageSeq = 0;

function toPickedImage(asset: ImagePicker.ImagePickerAsset): PickedImage | null {
  if (!asset.base64) return null;
  const approxBytes = Math.ceil((asset.base64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES) return null;
  imageSeq += 1;
  return {
    localId: `chat-img-${Date.now()}-${imageSeq}`,
    uri: asset.uri,
    name: asset.fileName ?? `photo-${imageSeq}.jpg`,
    mimeType: "image/jpeg",
    base64: asset.base64,
    size: approxBytes,
    uploadState: "pending"
  };
}

/** 从相册选择图片（支持多选，自动压缩为 JPEG base64） */
export async function pickImagesFromLibrary(existingCount: number): Promise<PickedImage[]> {
  const remaining = Math.max(0, MAX_CHAT_IMAGES - existingCount);
  if (remaining === 0) throw new Error(`单条消息最多附加 ${MAX_CHAT_IMAGES} 张图片`);

  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) {
    if (!permission.canAskAgain) {
      Alert.alert("需要相册权限", "请在系统设置中允许 ocira 访问相册，以选择图片。", [
        { text: "取消", style: "cancel" },
        { text: "打开设置", onPress: () => void Linking.openSettings() }
      ]);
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
  const picked = result.assets.map(toPickedImage).filter((item): item is PickedImage => item !== null);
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
      Alert.alert("需要相机权限", "请在系统设置中允许 ocira 使用相机拍照。", [
        { text: "取消", style: "cancel" },
        { text: "打开设置", onPress: () => void Linking.openSettings() }
      ]);
      return null;
    }
    throw new Error("需要相机权限才能拍照");
  }

  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ["images"],
    quality: 0.72,
    base64: true
  });
  if (result.canceled || !result.assets[0]) return null;
  const picked = toPickedImage(result.assets[0]);
  if (!picked) throw new Error("拍摄的图片过大或无法读取");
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
