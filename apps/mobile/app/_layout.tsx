import { Stack, useRootNavigationState, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import * as Notifications from "expo-notifications";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { routeNotificationData } from "@/lib/notification-navigation";
import { PermissionSheet } from "@/components/PermissionSheet";
import { WelcomeOverlay } from "@/components/WelcomeOverlay";
import { dismissWelcome, INITIAL_WELCOME, syncWelcomeAccount } from "@/lib/welcome-transition";
import { HistoryDrawer } from "@/components/HistoryDrawer";
import { useReducedMotion } from "@/components/ui";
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
  const reducedMotion = useReducedMotion();
  const { ready, session } = useSession();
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
    if (!ready || !rootKey) return;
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
        <ActivityIndicator color={theme.textSecondary} />
      </View>
    );
  }

  return (
    <>
      <StatusBar style={theme.mode === "dark" ? "light" : "dark"} />
      <View style={{ flex: 1 }} accessibilityElementsHidden={showingWelcome}
        importantForAccessibility={showingWelcome ? "no-hide-descendants" : "auto"}
        pointerEvents={showingWelcome ? "none" : "auto"}>
        <Stack screenOptions={{
          headerShown: false,
          animation: reducedMotion ? "none" : "default",
          contentStyle: { backgroundColor: theme.bg }
        }} />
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
