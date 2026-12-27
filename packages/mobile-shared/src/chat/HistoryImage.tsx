import { type ComponentRef, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  PanResponder,
  Platform,
  ScrollView,
  useWindowDimensions,
  Pressable,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ImageOff, X, ZoomIn, ZoomOut } from "lucide-react-native";
import type { CloudAttachmentView } from "../lib/types";
import { useSession } from "../state/session";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { Appear, PressableScale, useReducedMotion } from "../components/ui";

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
  const [zoom, setZoom] = useState(false);
  const horizontal = useRef<ComponentRef<typeof ScrollView>>(null);
  const vertical = useRef<ComponentRef<typeof ScrollView>>(null);
  const { width, height } = useWindowDimensions();
  const photoHeight = Math.max(1, height - insets.top - insets.bottom - 136);
  const nativeZoom = useRef<ComponentRef<typeof ScrollView>>(null);
  const lastTap = useRef(0);
  const toggleZoom = (cx = width / 2, cy = photoHeight / 2) => {
    if (Platform.OS !== "ios") { setZoom(!zoom); return; }
    // UIScrollView owns pinch, pan and bounce. Both paths use the same native zoom rect.
    const w = zoom ? width : width / 2;
    const h = zoom ? photoHeight : photoHeight / 2;
    nativeZoom.current?.scrollResponderZoomTo({
      x: Math.max(0, Math.min(cx - w / 2, width - w)),
      y: Math.max(0, Math.min(cy - h / 2, photoHeight - h)),
      width: w, height: h, animated: !reduced
    });
  };
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !zoom && g.numberActiveTouches === 1 && g.dy > 15 && g.dy > Math.abs(g.dx),
    onPanResponderRelease: (_, g) => { if (g.dy > 84 || (g.dy > 38 && g.vy > .85)) setPreview(false); }
  }), [zoom]);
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
        onPress={() => { lastTap.current = 0; setZoom(false); setPreview(true); }}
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
          <View {...swipe.panHandlers} style={{ height: photoHeight, width }}>
            {Platform.OS === "ios" ? (
              <ScrollView ref={nativeZoom} minimumZoomScale={1} maximumZoomScale={4} pinchGestureEnabled
                contentInsetAdjustmentBehavior="never" centerContent showsVerticalScrollIndicator={false}
                showsHorizontalScrollIndicator={false} bouncesZoom={!reduced} scrollEventThrottle={50}
                onScroll={({ nativeEvent }) => setZoom((nativeEvent.zoomScale ?? 1) > 1.01)}>
                <Pressable accessible={false} onPress={({ nativeEvent }) => {
                  const now = Date.now();
                  if (now - lastTap.current < 300) {
                    lastTap.current = 0;
                    toggleZoom(nativeEvent.locationX, nativeEvent.locationY);
                  } else lastTap.current = now;
                }}>
                  <Image source={{ uri: url }} resizeMode="contain" accessibilityLabel={attachment.name || "历史图片"}
                    style={{ width, height: photoHeight }} />
                </Pressable>
              </ScrollView>
            ) : (
              <Appear key={String(zoom)} offset={zoom ? 0 : 14}>
                <ScrollView
                  ref={horizontal} horizontal scrollEnabled={zoom} bounces={false} showsHorizontalScrollIndicator={false}
                  onContentSizeChange={(w) => {
                    if (zoom) horizontal.current?.scrollTo({ x: Math.max(0, (w - width) / 2), animated: false });
                  }}
                >
                  <ScrollView
                    ref={vertical} scrollEnabled={zoom} nestedScrollEnabled bounces={false} style={{ height: photoHeight }}
                    onContentSizeChange={(_, h) => {
                      if (zoom) vertical.current?.scrollTo({ y: Math.max(0, (h - photoHeight) / 2), animated: false });
                    }}
                  >
                    <Image source={{ uri: url }} resizeMode="contain" accessibilityLabel={attachment.name || "历史图片"}
                      style={{ width: zoom ? width * 2 : width, height: zoom ? photoHeight * 2 : photoHeight }} />
                  </ScrollView>
                </ScrollView>
              </Appear>
            )}
          </View>
          <PressableScale accessibilityLabel={zoom ? "还原图片" : "放大图片"} onPress={() => toggleZoom()}
            containerStyle={[styles.zoomPosition, { bottom: insets.bottom + spacing.m }]} style={styles.closeButton}>
            {zoom ? <ZoomOut size={22} color="#FFF" /> : <ZoomIn size={22} color="#FFF" />}
          </PressableScale>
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
    backgroundColor: "#0D0F1D",
    alignItems: "center",
    justifyContent: "center"
  },
  zoomPosition: { position: "absolute", right: spacing.l },
  closePosition: { position: "absolute", right: spacing.l },
  closeButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#30334B",
    alignItems: "center",
    justifyContent: "center"
  },
  previewName: {
    position: "absolute",
    left: 20,
    right: 68,
    color: "#ffffff",
    lineHeight: 30,
    fontSize: 14
  }
});
