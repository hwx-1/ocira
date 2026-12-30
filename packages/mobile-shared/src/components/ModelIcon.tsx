import { Cloud, Cpu, KeyRound } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { resolveMobileModelIconKey } from "./model-icon-family";
import { OFFICIAL_MOBILE_MODEL_ICONS } from "./official-model-icons";

/** 官方透明模型原型图标（零底色，随浅色/深色主题自动适配单色图标）。 */
export function ModelIcon({
  id,
  actualModelName,
  displayName,
  source,
  size = 18
}: {
  id?: string | null;
  actualModelName?: string | null;
  displayName?: string | null;
  source?: "official" | "byok" | string;
  size?: number;
}) {
  const { theme } = useTheme();
  const key = resolveMobileModelIconKey({ id, actualModelName, displayName });
  const Official = key ? OFFICIAL_MOBILE_MODEL_ICONS[key] : undefined;
  if (Official) {
    return <Official size={size} color={theme.text} />;
  }
  if (source === "byok") {
    return <KeyRound size={size} color={theme.textSecondary} strokeWidth={1.8} />;
  }
  if (source === "official") {
    return <Cloud size={size} color={theme.textSecondary} strokeWidth={1.8} />;
  }
  return <Cpu size={size} color={theme.textSecondary} strokeWidth={1.8} />;
}
