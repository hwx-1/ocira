import { useRootNavigationState, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Text, View } from "react-native";
import * as Notifications from "expo-notifications";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { routeNotificationData } from "@/notifications/notification-navigation";
import { Button } from "@/components/ui";
import { PermissionSheet } from "@/media/PermissionSheet";
import { WelcomeOverlay } from "@/welcome/WelcomeOverlay";
import { dismissWelcome, INITIAL_WELCOME, syncWelcomeAccount } from "@/welcome/welcome-transition";
import { HistoryDrawer } from "@/chat/HistoryDrawer";
import { Routes } from "@/navigation/Routes";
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
  const { ready, retryRestore, session } = useSession();
  const segments = useSegments();
  const router = useRouter();
  const rootKey = useRootNavigationState()?.key;
  const onLogin = segments[0] === "login";
  const [pending, setPending] = useState<Notifications.NotificationResponse | null>(null);
  const handled = useRef<string | null>(null);
  const [welcome, setWelcome] = useState(INITIAL_WELCOME);
  const account = ready ? session?.user.id ?? null : null;
  const nextWelcome = syncWelcomeAccount(welcome, account);
  if (welcome !== nextWelcome) setWelcome(nextWelcome);
  const showingWelcome = account !== null && !nextWelcome.dismissed;

  // 登录门禁：未登录只放行 /login，登录后回到主界面
  useEffect(() => {
    if (Platform.OS === "ios" || !ready || !rootKey) return;
    if (!session && !onLogin) router.replace("/login");
    else if (session && onLogin) router.replace("/");
  }, [ready, rootKey, session, onLogin, router]);

  useEffect(() => {
    let active = true;
    let receivedLive = false;
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      receivedLive = true;
      setPending(response);
    });
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (active && !receivedLive && response) setPending(response);
    }).catch(() => undefined);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!ready || !rootKey || !session || onLogin || !pending) return;
    const request = pending.notification.request;
    const key = `${request.identifier}:${pending.actionIdentifier}`;
    if (handled.current !== key) {
      handled.current = key;
      routeNotificationData(router, request.content.data);
    }
    setPending(null);
    void Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
  }, [ready, rootKey, session, onLogin, pending, router]);

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: theme.bg }}>
        {retryRestore ? (
          <View style={{ padding: 24, gap: 16 }}>
            <Text accessibilityRole="alert" style={{ color: theme.text, textAlign: "center" }}>
              暂时无法读取本机登录信息，请解锁设备后重试。
            </Text>
            <Button label="重试" onPress={retryRestore} />
          </View>
        ) : <ActivityIndicator color={theme.textSecondary} />}
      </View>
    );
  }

  return (
    <>
      <StatusBar style={theme.mode === "dark" ? "light" : "dark"} />
      <View style={{ flex: 1 }} accessibilityElementsHidden={showingWelcome}
        importantForAccessibility={showingWelcome ? "no-hide-descendants" : "auto"}
        pointerEvents={showingWelcome ? "none" : "auto"}>
        <Routes />
        {session ? <>
          <HistoryDrawer />
          <PermissionSheet />
        </> : null}
      </View>
      {showingWelcome && account ? (
        <WelcomeOverlay key={account} running={Boolean(rootKey && !onLogin)}
          onFinish={() => setWelcome((current) => dismissWelcome(current, account))} />
      ) : null}
    </>
  );
}
