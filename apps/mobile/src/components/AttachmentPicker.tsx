import { useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { ImagePlus, X } from "lucide-react-native";
import { pickTaskImages, type PickedImage } from "../lib/attachments";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { IconButton, PressableScale } from "./ui";

/** 选择图片并在本地维护上传态；父组件通过 ref-like onChange 拿到已上传附件 ID。 */
export function AttachmentPicker({
  images,
  onChange,
  disabled,
  onError
}: {
  images: PickedImage[];
  onChange: (images: PickedImage[]) => void;
  disabled?: boolean;
  onError: (message: string) => void;
}) {
  const { theme } = useTheme();
  const { uploadAttachment, capabilities } = useRemote();
  const [picking, setPicking] = useState(false);
  const supported = capabilities.includes("remote.attachments.v1");
  if (!supported) return null;

  const select = async () => {
    setPicking(true);
    try {
      const added = await pickTaskImages(images.length);
      if (added.length > 0) onChange([...images, ...added]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const remove = (localId: string) => onChange(images.filter((image) => image.localId !== localId));

  const upload = async (image: PickedImage) => {
    if (image.uploadState === "uploaded" || image.uploadState === "uploading") return;
    if (!image.base64 || image.error) return;
    onChange(images.map((item) => item.localId === image.localId ? { ...item, uploadState: "uploading", error: undefined } : item));
    try {
      const attachment = await uploadAttachment({ name: image.name, mimeType: image.mimeType, data: image.base64 });
      onChange(images.map((item) => item.localId === image.localId ? { ...item, uploadState: "uploaded", attachment } : item));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onChange(images.map((item) => item.localId === image.localId ? { ...item, uploadState: "failed", error: message } : item));
      onError(message);
    }
  };

  return (
    <View style={styles.container}>
      {images.length > 0 ? (
        <View style={styles.row}>
          {images.map((image) => (
            <View key={image.localId} style={styles.thumbWrap}>
              <Image source={{ uri: image.uri }} style={[styles.thumb, { borderColor: theme.border }]} />
              <View style={styles.remove}>
                <IconButton icon={X} label={`移除 ${image.name}`} size={12} onPress={() => remove(image.localId)} />
              </View>
              {image.uploadState === "failed" ? (
                <PressableScale
                  accessibilityLabel={`重试上传 ${image.name}`}
                  onPress={() => void upload(image)}
                  style={[styles.stateChip, { backgroundColor: theme.redBg }]}
                >
                  <Text style={[styles.stateText, { color: theme.red }]}>重试</Text>
                </PressableScale>
              ) : (
                <View style={[styles.stateChip, { backgroundColor: image.uploadState === "uploaded" ? theme.greenBg : theme.bgSubtle }]}>
                  <Text style={[styles.stateText, { color: image.uploadState === "uploaded" ? theme.green : theme.textTertiary }]}>
                    {image.uploadState === "uploaded" ? "已上传" : image.uploadState === "uploading" ? "上传中" : "待上传"}
                  </Text>
                </View>
              )}
            </View>
          ))}
        </View>
      ) : null}
      <PressableScale
        accessibilityLabel="添加图片附件"
        disabled={disabled || picking || images.length >= 4}
        onPress={() => void select()}
        style={[styles.addButton, { borderColor: theme.border, opacity: disabled ? 0.4 : 1 }]}
      >
        <ImagePlus size={16} color={theme.textSecondary} strokeWidth={2} />
        <Text style={[styles.addText, { color: theme.textSecondary }]}>{picking ? "打开相册…" : "添加图片"}</Text>
      </PressableScale>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.s },
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s },
  thumbWrap: { width: 76, gap: 4 },
  thumb: { width: 76, height: 76, borderRadius: radius.m, borderWidth: StyleSheet.hairlineWidth },
  remove: { position: "absolute", top: -6, right: -6, backgroundColor: "rgba(0,0,0,0.55)", borderRadius: radius.pill },
  stateChip: { borderRadius: radius.s, paddingHorizontal: 6, paddingVertical: 3, alignSelf: "flex-start" },
  stateText: { ...typeScale.caption, fontSize: 10, fontWeight: "600" },
  addButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 38,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    borderStyle: "dashed"
  },
  addText: { ...typeScale.caption, fontWeight: "500" }
});
