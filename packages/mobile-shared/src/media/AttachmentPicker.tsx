import { useState } from "react";
import { Image, ScrollView, StyleSheet, Text, View } from "react-native";
import { ImagePlus, X } from "lucide-react-native";
import { MAX_IMAGE_ATTACHMENTS, pickTaskImages, type PickedImage } from "./attachments";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale } from "../components/ui";

export function AttachmentPicker({
  images, onChange, disabled, onError
}: {
  images: PickedImage[];
  onChange: (images: PickedImage[]) => void;
  disabled?: boolean;
  onError: (message: string) => void;
}) {
  const { theme } = useTheme();
  const { capabilities } = useRemote();
  const [picking, setPicking] = useState(false);
  if (!capabilities.includes("remote.attachments.v1") && !images.length) return null;
  const full = images.length >= MAX_IMAGE_ATTACHMENTS;
  const select = async () => {
    if (picking || disabled || full) return;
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
  const errors = images.filter((image) => image.error || image.uploadState === "failed");
  return (
    <View style={styles.container}>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.row} showsHorizontalScrollIndicator={false}>
        {images.map((image) => (
          <PressableScale
            key={image.localId}
            disabled={disabled || picking}
            accessibilityLabel={`移除图片：${image.name}${image.uploadState === "uploaded" ? "，已上传" : ""}`}
            onPress={() => onChange(images.filter((item) => item.localId !== image.localId))}
            style={styles.thumbWrap}
          >
            <Image source={{ uri: image.uri }} style={styles.thumb} />
            <View style={styles.remove}><X size={14} color="#fff" strokeWidth={2.3} /></View>
          </PressableScale>
        ))}
        {!full && capabilities.includes("remote.attachments.v1") ? (
          <PressableScale accessibilityLabel="添加图片附件" disabled={disabled || picking} onPress={() => void select()}
            style={[styles.addButton, disabled && styles.disabled]}>
            <ImagePlus size={18} color={theme.textSecondary} />
            <Text style={[styles.addText, { color: theme.textSecondary }]}>{picking ? "打开相册…" : images.length ? "继续添加" : "添加图片"}</Text>
          </PressableScale>
        ) : null}
      </ScrollView>
      {errors.map((image) => (
        <Text key={image.localId} accessibilityRole="alert" style={[styles.error, { color: theme.red }]}>
          {image.name}：{image.error ?? "图片不可用"}，点击缩略图移除后重新选择。
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.xs },
  row: { alignItems: "center", gap: spacing.s },
  thumbWrap: { width: 58, height: 58 },
  thumb: { width: 58, height: 58, borderRadius: radius.m },
  remove: { position: "absolute", top: 2, right: 2, padding: 3, backgroundColor: "rgba(0,0,0,0.65)", borderRadius: radius.pill },
  addButton: { flexDirection: "row", alignItems: "center", gap: spacing.s, minHeight: 44 },
  addText: { ...typeScale.callout, fontWeight: "500" },
  disabled: { opacity: 0.45 },
  error: { ...typeScale.footnote }
});
