import { Stack, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { ActivityIndicator, View } from "react-native";
import * as Notifications from "expo-notifications";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { routeNotificationData } from "@/lib/notification-navigation";
import { HistoryDrawer } from "@/components/HistoryDrawer";
import { ChatProvider } from "@/state/chat";
import { DrawerProvider } from "@/state/drawer";
import { RemoteProvider } from "@/state/remote";
import { SessionProvider, useSession } from "@/state/session";
import { ThemeProvider, useTheme } from "@/theme/ThemeProvider";

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <SessionProvider>
          <ChatProvider>
            <RemoteProvider>
              <DrawerProvider>
                <RootNavigator />
              </DrawerProvider>
            </RemoteProvider>
          </ChatProvider>
        </SessionProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function RootNavigator() {
  const { theme } = useTheme();
  const { ready, session } = useSession();
  const segments = useSegments();
  const router = useRouter();

  // 登录门禁：未登录只放行 /login，登录后回到主界面
  useEffect(() => {
    if (!ready) return;
    const onLogin = segments[0] === "login";
    if (!session && !onLogin) router.replace("/login");
    else if (session && onLogin) router.replace("/");
  }, [ready, session, segments, router]);

  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      routeNotificationData(router, response.notification.request.content.data);
    });
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) routeNotificationData(router, response.notification.request.content.data);
    });
    return () => subscription.remove();
  }, [router]);

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: theme.bg }}>
        <ActivityIndicator color={theme.textSecondary} />
      </View>
    );
  }

  return (
    <>
      <StatusBar style={theme.mode === "dark" ? "light" : "dark"} />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.bg } }} />
      {session ? <HistoryDrawer /> : null}
    </>
  );
}
