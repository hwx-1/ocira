import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openBrowserAsync } from "expo-web-browser";
import { Globe, KeyRound, Mail } from "lucide-react-native";
import { GitHubIcon, GoogleIcon } from "@/components/BrandIcons";
import { AppMark, Appear, Button, Field, PressableScale, Screen, Sheet } from "@/components/ui";
import type { OAuthProvider } from "@/lib/cloud-api";
import { loginCodeTicket, loginDigits, loginEmail, retrySeconds, type LoginCodeTicket } from "@/lib/login-flow";
import { CLOUD_ERRORS } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

const PROVIDERS: { id: OAuthProvider; name: string }[] = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" }
];

type Panel = "email" | "code" | "server";
type Action = OAuthProvider | "send" | "verify" | "server" | "terms" | "privacy";

function useCooldown(ticket: LoginCodeTicket | null, email: string, visible: boolean) {
  const [now, setNow] = useState(Date.now);
  const remaining = retrySeconds(ticket, email, now);
  const running = visible && remaining > 0;
  useEffect(() => {
    if (!running) return;
    const tick = () => setNow(Date.now());
    tick();
    const interval = setInterval(tick, 1000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") tick();
    });
    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [ticket, running]);
  return remaining;
}

export default function LoginScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { sendCode, login, loginWithProvider, api } = useSession();
  const [panel, setPanel] = useState<Panel>("email");
  const [visible, setVisible] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [ticket, setTicket] = useState<LoginCodeTicket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const locked = useRef(false);
  const [serverUrl, setServerUrl] = useState(() => api.getServerUrl());
  const [serverDraft, setServerDraft] = useState("");
  const [providers, setProviders] = useState<OAuthProvider[]>([]);
  const cooldown = useCooldown(ticket, email, visible && panel !== "server");
  const busy = pending !== null;

  useEffect(() => {
    let alive = true;
    void api.oauthProviders().then((list) => {
      if (alive) setProviders(list.filter((item) => item.configured).map((item) => item.id));
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [api, serverUrl]);

  // Keyboard submit and a tap can arrive before React commits the disabled state.
  const run = async (action: Action, task: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setPending(action);
    setError(null);
    try {
      await task();
    } catch (err) {
      const message = err instanceof Error ? err.message : "操作失败，请重试";
      if (message !== "已取消授权") setError(message);
    } finally {
      locked.current = false;
      setPending(null);
    }
  };

  const open = (next: Panel) => {
    if (locked.current) return;
    if (next === "server") setServerDraft(api.getServerUrl());
    setCode("");
    setError(null);
    setPanel(next);
    setVisible(true);
  };

  const close = () => {
    Keyboard.dismiss();
    setVisible(false);
    setError(null);
    setCode("");
  };

  const requestCode = () => {
    const target = loginEmail(email);
    if (!target) {
      setError("请输入有效的邮箱地址");
      return;
    }
    if (retrySeconds(ticket, target) > 0) {
      if (panel === "email") open("code");
      return;
    }
    void run("send", async () => {
      try {
        await sendCode(target);
      } catch (err) {
        // A code may already be in the inbox after a restart or lost response.
        if (!(err && typeof err === "object" && "code" in err && err.code === CLOUD_ERRORS.RATE_LIMITED)) throw err;
        setError("请使用上一封邮件中的验证码，或稍后重新发送。");
      }
      setEmail(target);
      setTicket(loginCodeTicket(target));
      setCode("");
      setPanel("code");
    });
  };

  const verify = () => {
    if (!ticket || code.length !== 6) {
      setError("请输入 6 位验证码");
      return;
    }
    void run("verify", async () => {
      await login(ticket.email, code);
      // The root auth gate also handles a pending notification after login.
      close();
    });
  };

  const saveServer = () => {
    void run("server", async () => {
      if (!(await api.setServerUrl(serverDraft))) {
        setError("地址需以 http:// 或 https:// 开头");
        return;
      }
      const next = api.getServerUrl();
      if (next !== serverUrl) {
        setProviders([]);
        setTicket(null);
        setServerUrl(next);
      }
      close();
    });
  };

  const showPolicy = (page: "terms" | "privacy") => {
    void run(page, async () => {
      await openBrowserAsync(`https://app.hwxzi.top/${page}`);
    });
  };

  const configured = PROVIDERS.filter(({ id }) => providers.includes(id));
  const resume = ticket && ticket.email === loginEmail(email);
  const title = panel === "server" ? "服务器地址" : panel === "code" ? "输入验证码" : "邮箱登录";

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[styles.page, { paddingBottom: Math.max(insets.bottom, spacing.l) }]}
        showsVerticalScrollIndicator={false}
      >
        <Appear style={styles.main} offset={8}>
          <View style={styles.identity}>
            <AppMark size={72} />
            <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>登录 Ocira</Text>
            <Text style={[styles.subtitle, { color: theme.textSecondary }]}>在手机上继续桌面端的对话和任务。</Text>
          </View>

          <View style={styles.methods}>
            <Button
              size="lg"
              icon={Mail}
              label={resume ? "继续邮箱验证" : "使用邮箱继续"}
              onPress={() => open(resume ? "code" : "email")}
              disabled={busy}
            />
            {configured.length > 0 ? (
              <Appear style={styles.oauthWrap} offset={4}>
                <View style={styles.oauthDivider}>
                  <View style={[styles.oauthLine, { backgroundColor: theme.border }]} />
                  <Text style={[styles.oauthDividerText, { color: theme.textTertiary }]}>或使用以下方式</Text>
                  <View style={[styles.oauthLine, { backgroundColor: theme.border }]} />
                </View>
                <View style={styles.row}>
                  {configured.map(({ id, name }) => (
                    <PressableScale
                      key={id}
                      accessibilityLabel={`使用 ${name} 登录`}
                      accessibilityState={{ busy: pending === id, disabled: busy }}
                      disabled={busy}
                      onPress={() => void run(id, () => loginWithProvider(id))}
                      containerStyle={styles.providerContainer}
                      style={[
                        styles.provider,
                        {
                          backgroundColor: theme.bgSubtle,
                          borderColor: theme.border,
                          opacity: busy && pending !== id ? 0.45 : 1
                        }
                      ]}
                    >
                      {pending === id ? <ActivityIndicator color={theme.text} /> : id === "google" ? (
                        <GoogleIcon size={18} />
                      ) : <GitHubIcon size={18} color={theme.text} />}
                      <Text style={[styles.providerName, { color: theme.text }]}>{name}</Text>
                    </PressableScale>
                  ))}
                </View>
              </Appear>
            ) : null}
            {!visible && error ? (
              <Text accessibilityRole="alert" style={[styles.subtitle, { color: theme.red }]}>{error}</Text>
            ) : null}
          </View>
        </Appear>

        <View style={styles.footer}>
          {__DEV__ ? (
            <PressableScale
              accessibilityLabel={`修改服务器地址，当前为 ${serverUrl}`}
              onPress={() => open("server")}
              disabled={busy}
              style={styles.server}
            >
              <Globe size={15} color={theme.textSecondary} />
              <Text style={[styles.serverUrl, { color: theme.textSecondary }]} numberOfLines={1}>{serverUrl}</Text>
            </PressableScale>
          ) : null}
          <View style={styles.consent}>
            <Text style={[styles.legal, { color: theme.textSecondary }]}>继续即表示同意</Text>
            <PressableScale accessibilityRole="link" disabled={busy} onPress={() => showPolicy("terms")} style={styles.link}>
              <Text style={[styles.legal, { color: theme.text }]}>服务条款</Text>
            </PressableScale>
            <Text style={[styles.legal, { color: theme.textSecondary }]}>和</Text>
            <PressableScale accessibilityRole="link" disabled={busy} onPress={() => showPolicy("privacy")} style={styles.link}>
              <Text style={[styles.legal, { color: theme.text }]}>隐私政策</Text>
            </PressableScale>
          </View>
        </View>
      </ScrollView>

      <Sheet visible={visible} dismissible={!busy} onClose={() => { if (!locked.current) close(); }} title={title}>
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.sheet}>
          <Appear key={panel} offset={4} style={styles.step}>
            {panel === "code" ? (
              <>
                <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: theme.textSecondary }]}>
                  验证码已发至 {ticket?.email}
                </Text>
                <Field
                  accessibilityLabel="邮箱验证码"
                  icon={KeyRound}
                  autoFocus
                  textContentType="oneTimeCode"
                  autoComplete="one-time-code"
                  keyboardType="number-pad"
                  returnKeyType="go"
                  autoCorrect={false}
                  placeholder="6 位数字"
                  value={code}
                  editable={!busy}
                  onChangeText={(value) => { setError(null); setCode(loginDigits(value)); }}
                  onSubmitEditing={verify}
                  error={error}
                  style={styles.code}
                />
                <Button label="登录" size="lg" onPress={verify} disabled={code.length !== 6 || pending === "send"} loading={pending === "verify"} />
                <View style={styles.codeActions}>
                  <Button label="更换邮箱" variant="ghost" onPress={() => open("email")} disabled={busy} />
                  <Button
                    label={cooldown > 0 ? `${cooldown} 秒后重发` : "重新发送"}
                    variant="ghost"
                    loading={pending === "send"}
                    disabled={cooldown > 0 || pending === "verify"}
                    onPress={requestCode}
                  />
                </View>
              </>
            ) : panel === "email" ? (
              <>
                <Text style={[styles.detail, { color: theme.textSecondary }]}>首次验证会自动创建账号，无需密码。</Text>
                <Field
                  accessibilityLabel="邮箱地址"
                  icon={Mail}
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  textContentType="emailAddress"
                  autoComplete="email"
                  returnKeyType="send"
                  placeholder="you@example.com"
                  value={email}
                  editable={!busy}
                  onChangeText={(value) => { setError(null); setEmail(value); }}
                  onSubmitEditing={requestCode}
                  error={error}
                />
                <Button
                  label={cooldown > 0 ? "输入已收到的验证码" : "发送验证码"}
                  size="lg"
                  disabled={!email.trim()}
                  loading={pending === "send"}
                  onPress={requestCode}
                />
              </>
            ) : __DEV__ ? (
              <>
                <Field
                  accessibilityLabel="服务器地址"
                  icon={Globe}
                  autoFocus
                  keyboardType="url"
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="done"
                  placeholder="https://relay.example.com"
                  value={serverDraft}
                  editable={!busy}
                  onChangeText={(value) => { setError(null); setServerDraft(value); }}
                  onSubmitEditing={saveServer}
                  hint="仅限开发调试，切换服务器后需重新验证。"
                  error={error}
                />
                <Button label="保存" onPress={saveServer} disabled={!serverDraft.trim()} loading={pending === "server"} />
              </>
            ) : null}
          </Appear>
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, alignItems: "center", paddingHorizontal: spacing.xl, paddingTop: spacing.xl },
  main: { flexGrow: 1, width: "100%", maxWidth: 400, justifyContent: "center", gap: 44, paddingVertical: spacing.xxl },
  identity: { alignItems: "center", gap: spacing.s },
  title: { ...typeScale.largeTitle, marginTop: spacing.m, textAlign: "center" },
  subtitle: { ...typeScale.callout, textAlign: "center" },
  methods: { gap: spacing.m },
  oauthWrap: { gap: spacing.m },
  oauthDivider: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  oauthLine: { flex: 1, height: StyleSheet.hairlineWidth },
  oauthDividerText: { ...typeScale.caption, fontWeight: "400" },
  row: { flexDirection: "row", gap: spacing.s },
  providerContainer: { flex: 1 },
  provider: {
    minHeight: 46,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.m,
    gap: spacing.s
  },
  providerName: { ...typeScale.callout, fontWeight: "600" },
  footer: { alignItems: "center", maxWidth: 460, width: "100%" },
  server: { flexDirection: "row", alignItems: "center", gap: spacing.s, minHeight: 44 },
  serverUrl: { ...typeScale.footnote, flexShrink: 1 },
  consent: { flexDirection: "row", justifyContent: "center", flexWrap: "wrap", alignItems: "center" },
  link: { minHeight: 44, paddingHorizontal: spacing.xs, justifyContent: "center" },
  legal: { ...typeScale.footnote },
  sheet: { paddingHorizontal: spacing.l, paddingVertical: spacing.m, alignItems: "center" },
  step: { width: "100%", maxWidth: 460, gap: spacing.l },
  detail: { ...typeScale.callout },
  code: { letterSpacing: 3, fontSize: 18, fontVariant: ["tabular-nums"] },
  codeActions: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }
});
