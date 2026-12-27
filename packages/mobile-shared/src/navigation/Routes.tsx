import { Stack } from "expo-router";
import { useReducedMotion } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";

export function Routes() {
  const { theme } = useTheme();
  const reducedMotion = useReducedMotion();
  return <Stack screenOptions={{
    headerShown: false, animation: reducedMotion ? "none" : "slide_from_right",
    gestureEnabled: true, contentStyle: { backgroundColor: theme.bg }
  }} />;
}
