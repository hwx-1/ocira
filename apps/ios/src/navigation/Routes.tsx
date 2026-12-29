import { Stack } from "expo-router";
import { useReducedMotion } from "@/components/ui";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";

// Keep the sign-in page out of the native back stack. Removing the protected
// group on sign-out also disposes the previous account's tab and detail state.
export function Routes() {
  const { session } = useSession();
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  return <Stack screenOptions={{
    headerShown: false, animation: reduced ? "none" : "default",
    gestureEnabled: true, contentStyle: { backgroundColor: theme.bg }
  }}>
    <Stack.Protected guard={!!session}>
      <Stack.Screen name="(tabs)" options={{ animation: "none" }} />
      <Stack.Screen name="chats" />
      <Stack.Screen name="pair" />
      <Stack.Screen name="computer" />
      <Stack.Screen name="memories" />
      <Stack.Screen name="group-create" />
      <Stack.Screen name="group/[id]" />
      <Stack.Screen name="task/[id]" />
      <Stack.Screen name="changes/[id]" />
      <Stack.Screen name="terminal/[id]" />
      <Stack.Screen name="cloud-task/[deviceId]/[taskId]" />
    </Stack.Protected>
    <Stack.Protected guard={!session}>
      <Stack.Screen name="login" options={{ gestureEnabled: false, animation: reduced ? "none" : "fade" }} />
    </Stack.Protected>
  </Stack>;
}
