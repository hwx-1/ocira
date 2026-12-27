import { useEffect, useState } from "react";
import { Linking, Platform, ScrollView, Text } from "react-native";
import { Settings2 } from "lucide-react-native";
import { Button, Sheet } from "../components/ui";
import { subscribePermissionNotice, type PermissionNotice } from "./permission-notice";
import { useTheme } from "../theme/ThemeProvider";
import { spacing, typeScale } from "../theme/tokens";

const COPY: Record<PermissionNotice, [title: string, message: string]> = {
  photos: ["允许访问照片", "在系统设置中允许 Ocira 访问照片，随后就能给消息添加图片。"],
  camera: ["允许使用相机", "在系统设置中开启 Ocira 的相机权限，随后就能拍照添加到消息。"],
  voice: ["允许语音输入", (Platform.OS as string) === "harmony"
    ? "在系统设置中允许 Ocira 使用麦克风，并确认已安装中文离线语音包。"
    : Platform.OS === "android"
      ? "在系统设置中允许 Ocira 使用麦克风。"
      : "在系统设置中开启 Ocira 的麦克风与语音识别权限。"]
};

export function PermissionSheet() {
  const { theme } = useTheme();
  const [notice, setNotice] = useState<PermissionNotice | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => subscribePermissionNotice((next) => {
    setError(false);
    setNotice(next);
  }), []);
  const [title, message] = notice ? COPY[notice] : ["权限设置", ""];
  return (
    <Sheet art="privacy" centered visible={notice !== null} onClose={() => setNotice(null)} title={title}>
      <ScrollView contentContainerStyle={{ paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m }}>
        <Text style={{ ...typeScale.body, color: theme.textSecondary }}>{message}</Text>
        {error ? <Text accessibilityRole="alert" style={{ ...typeScale.footnote, color: theme.red }}>无法打开设置，请手动进入系统设置。</Text> : null}
        <Button icon={Settings2} label="打开系统设置" onPress={() => {
          void Linking.openSettings().then(() => setNotice(null)).catch(() => setError(true));
        }} />
        <Button label="暂不设置" variant="ghost" onPress={() => setNotice(null)} />
      </ScrollView>
    </Sheet>
  );
}
