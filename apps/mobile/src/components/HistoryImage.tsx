import { useState } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ImageOff, X } from "lucide-react-native";
import type { CloudAttachmentView } from "../lib/types";
import { useSession } from "../state/session";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale, useReducedMotion } from "./ui";

/**
 * 历史图片：服务端详情已返回短期签名 URL，因此 <Image> 无需也不能附加 Authorization。
 * 相对路径在这里补全为当前云网关；OSS 绝对地址保持原样。
 */
export function HistoryImage({ attachment }: { attachment: CloudAttachmentView }) {
  const { api } = useSession();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const { theme } = useTheme();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(false);
  const rawUrl = attachment.url;
  const url = rawUrl ? api.resolveHistoryAssetUrl(rawUrl) : null;

  if (!url || failed) {
    return (
      <View style={[styles.unavailable, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
        <ImageOff size={17} color={theme.textTertiary} />
        <Text style={[styles.unavailableText, { color: theme.textTertiary }]} numberOfLines={1}>
          {rawUrl ? "图片加载失败" : "图片链接已过期，请重新打开会话"}
        </Text>
      </View>
    );
  }

  return (
    <>
      <PressableScale
        accessibilityLabel={`查看图片：${attachment.name || "历史附件"}`}
        onPress={() => setPreview(true)}
        scaleTo={0.98}
        style={[styles.thumbWrap, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}
      >
        <Image
          source={{ uri: url }}
          style={styles.thumb}
          resizeMode="cover"
          onLoadStart={() => setLoading(true)}
          onLoadEnd={() => setLoading(false)}
          onError={() => setFailed(true)}
          accessibilityLabel={attachment.name || "历史图片"}
        />
        {loading ? (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator size="small" color={theme.textSecondary} />
          </View>
        ) : null}
      </PressableScale>

      <Modal visible={preview} transparent animationType={reduced ? "none" : "fade"} onRequestClose={() => setPreview(false)}>
        <View accessibilityViewIsModal onAccessibilityEscape={() => setPreview(false)} style={styles.previewRoot}>
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={() => setPreview(false)} />
          <Image source={{ uri: url }} style={styles.fullImage} resizeMode="contain" />
          <PressableScale
            accessibilityLabel="关闭图片预览"
            onPress={() => setPreview(false)}
            scaleTo={0.92}
            containerStyle={[styles.closePosition, { top: insets.top + spacing.m }]}
            style={styles.closeButton}
          >
            <X size={22} color="#ffffff" />
          </PressableScale>
          <Text style={[styles.previewName, { bottom: insets.bottom + spacing.l }]} numberOfLines={1}>
            {attachment.name || "历史图片"}
          </Text>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  thumbWrap: {
    width: 184,
    height: 138,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    marginTop: spacing.xs
  },
  thumb: { width: "100%", height: "100%" },
  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.06)"
  },
  unavailable: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    maxWidth: 260,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  unavailableText: { ...typeScale.caption, flexShrink: 1 },
  previewRoot: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.94)",
    alignItems: "center",
    justifyContent: "center"
  },
  fullImage: { width: "100%", height: "78%" },
  closePosition: { position: "absolute", right: spacing.l },
  closeButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(0,0,0,0.62)",
    alignItems: "center",
    justifyContent: "center"
  },
  previewName: {
    position: "absolute",
    left: 28,
    right: 28,
    color: "#ffffff",
    textAlign: "center",
    fontSize: 13
  }
});
