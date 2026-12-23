import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openBrowserAsync } from "expo-web-browser";
import { Globe, KeyRound, Mail, Smartphone } from "lucide-react-native";
import { GitHubIcon, GoogleIcon } from "@/components/BrandIcons";
import { AppMark, Appear, Button, Field, PressableScale, Screen, Sheet } from "@/components/ui";
import type { OAuthProvider } from "@/lib/cloud-api";
import {
  COUNTRY_CODES,
  formatPhoneDisplay,
  loginCodeTicket,
  loginDigits,
  loginEmail,
  loginPhone,
  loginPhoneCodeTicket,
  phoneRetrySeconds,
  retrySeconds,
  type LoginCodeTicket,
  type LoginPhoneCodeTicket
} from "@/lib/login-flow";
import { CLOUD_ERRORS } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

const PROVIDERS: { id: OAuthProvider; name: string }[] = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" }
];

type Channel = "email" | "phone";
type Panel = "email" | "phone" | "code" | "server";
type Action = OAuthProvider | "send" | "verify" | "server" | "terms" | "privacy";

function useCooldown(
  channel: Channel,
  emailTicket: LoginCodeTicket | null,
  email: string,
  phoneTicket: LoginPhoneCodeTicket | null,
  phone: string,
  countryCode: string,
  visible: boolean
) {
  const [now, setNow] = useState(Date.now);
  const remaining =
    channel === "email"
      ? retrySeconds(emailTicket, email, now)
      : phoneRetrySeconds(phoneTicket, phone, countryCode, now);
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
  }, [emailTicket, phoneTicket, running]);
  return remaining;
}

export default function LoginScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { sendCode, login, sendPhoneCode, loginWithPhone, loginWithProvider, api } = useSession();
  const [panel, setPanel] = useState<Panel>("email");
  const [channel, setChannel] = useState<Channel>("email");
  const [visible, setVisible] = useState(false);
  const [email, setEmail] = useState("");
  const [countryCode, setCountryCode] = useState("+86");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [emailTicket, setEmailTicket] = useState<LoginCodeTicket | null>(null);
  const [phoneTicket, setPhoneTicket] = useState<LoginPhoneCodeTicket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const locked = useRef(false);
  const [serverUrl, setServerUrl] = useState(() => api.getServerUrl());
  const [serverDraft, setServerDraft] = useState("");
  const [providers, setProviders] = useState<OAuthProvider[]>([]);
  const activeChannel: Channel = panel === "phone" ? "phone" : panel === "email" ? "email" : channel;
  const cooldown = useCooldown(
    activeChannel,
    emailTicket,
    email,
    phoneTicket,
    phone,
    countryCode,
    visible && panel !== "server"
  );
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

  const open = (next: Panel, nextChannel?: Channel) => {
    if (locked.current) return;
    if (next === "server") setServerDraft(api.getServerUrl());
    if (next === "email") setChannel("email");
    else if (next === "phone") setChannel("phone");
    else if (nextChannel) setChannel(nextChannel);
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

  const requestEmailCode = () => {
    const target = loginEmail(email);
    if (!target) {
      setError("请输入有效的邮箱地址");
      return;
    }
    if (retrySeconds(emailTicket, target) > 0) {
      if (panel === "email") open("code", "email");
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
      setEmailTicket(loginCodeTicket(target));
      setChannel("email");
      setCode("");
      setPanel("code");
    });
  };

  const requestPhoneCode = () => {
    const target = loginPhone(phone, countryCode);
    if (!target) {
      setError(countryCode === "+86" ? "请输入有效的 11 位手机号" : "请输入有效的手机号");
      return;
    }
    if (phoneRetrySeconds(phoneTicket, target, countryCode) > 0) {
      if (panel === "phone") open("code", "phone");
      return;
    }
    void run("send", async () => {
      try {
        await sendPhoneCode(target);
      } catch (err) {
        if (!(err && typeof err === "object" && "code" in err && err.code === CLOUD_ERRORS.RATE_LIMITED)) throw err;
        setError("请使用刚刚收到的短信验证码，或稍后重新发送。");
      }
      setPhoneTicket(loginPhoneCodeTicket(target));
      setChannel("phone");
      setCode("");
      setPanel("code");
    });
  };

  const requestActiveCode = () => {
    if (channel === "phone") requestPhoneCode();
    else requestEmailCode();
  };

  const verify = () => {
    const activeTicket = channel === "phone" ? phoneTicket : emailTicket;
    if (!activeTicket || code.length !== 6) {
      setError("请输入 6 位验证码");
      return;
    }
    void run("verify", async () => {
      if (channel === "phone" && phoneTicket) {
        await loginWithPhone(phoneTicket.phone, code);
      } else if (emailTicket) {
        await login(emailTicket.email, code);
      }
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
        setEmailTicket(null);
        setPhoneTicket(null);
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
  const resumeEmail = Boolean(emailTicket && emailTicket.email === loginEmail(email));
  const resumePhone = Boolean(phoneTicket && phoneTicket.phone === loginPhone(phone, countryCode));
  const title =
    panel === "server"
      ? "服务器地址"
      : panel === "code"
        ? "输入验证码"
        : panel === "phone"
          ? "手机号登录 / 注册"
          : "邮箱登录 / 注册";
  const codeTargetDisplay =
    channel === "phone"
      ? phoneTicket
        ? formatPhoneDisplay(phoneTicket.phone)
        : ""
      : emailTicket?.email ?? "";

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[styles.page, { paddingBottom: Math.max(insets.bottom, spacing.l) }]}
        showsVerticalScrollIndicator={false}
      >
        <Appear style={styles.main} offset={8}>
          <View style={styles.identity}>
            <AppMark size={72} />
            <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>登录或注册 Ocira</Text>
            <Text style={[styles.subtitle, { color: theme.textSecondary }]}>在手机上继续桌面端的对话和任务。</Text>
          </View>

          <View style={styles.methods}>
            <Button
              size="lg"
              icon={Mail}
              label={resumeEmail ? "继续邮箱验证" : "使用邮箱继续"}
              onPress={() => open(resumeEmail ? "code" : "email", "email")}
              disabled={busy}
            />
            <Button
              size="lg"
              variant="secondary"
              icon={Smartphone}
              label={resumePhone ? "继续手机号验证" : "使用手机号继续"}
              onPress={() => open(resumePhone ? "code" : "phone", "phone")}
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
          <Appear key={`${panel}-${channel}`} offset={4} style={styles.step}>
            {panel === "code" ? (
              <>
                <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: theme.textSecondary }]}>
                  验证码已发至 {codeTargetDisplay}
                </Text>
                <Field
                  accessibilityLabel={channel === "phone" ? "短信验证码" : "邮箱验证码"}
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
                <Button
                  label="登录 / 注册"
                  size="lg"
                  onPress={verify}
                  disabled={code.length !== 6 || pending === "send"}
                  loading={pending === "verify"}
                />
                <View style={styles.codeActions}>
                  <Button
                    label={channel === "phone" ? "更换手机号" : "更换邮箱"}
                    variant="ghost"
                    onPress={() => open(channel)}
                    disabled={busy}
                  />
                  <Button
                    label={cooldown > 0 ? `${cooldown} 秒后重发` : "重新发送"}
                    variant="ghost"
                    loading={pending === "send"}
                    disabled={cooldown > 0 || pending === "verify"}
                    onPress={requestActiveCode}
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
                  onSubmitEditing={requestEmailCode}
                  error={error}
                />
                <Button
                  label={cooldown > 0 ? "输入已收到的验证码" : "发送验证码"}
                  size="lg"
                  disabled={!email.trim()}
                  loading={pending === "send"}
                  onPress={requestEmailCode}
                />
              </>
            ) : panel === "phone" ? (
              <>
                <Text style={[styles.detail, { color: theme.textSecondary }]}>首次短信验证会自动创建账号，无需密码。</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.countryStrip}
                  keyboardShouldPersistTaps="handled"
                >
                  {COUNTRY_CODES.map((item) => {
                    const selected = item.code === countryCode;
                    return (
                      <PressableScale
                        key={item.code}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.label} ${item.code}`}
                        accessibilityState={{ selected }}
                        disabled={busy}
                        onPress={() => {
                          setError(null);
                          setCountryCode(item.code);
                        }}
                        style={[
                          styles.countryChip,
                          {
                            backgroundColor: selected ? theme.accent : theme.bgSubtle,
                            borderColor: selected ? theme.accent : theme.border
                          }
                        ]}
                      >
                        <Text
                          style={[
                            styles.countryChipText,
                            { color: selected ? theme.accentContrast : theme.textSecondary }
                          ]}
                        >
                          {item.code} {item.label}
                        </Text>
                      </PressableScale>
                    );
                  })}
                </ScrollView>
                <Field
                  accessibilityLabel="手机号"
                  icon={Smartphone}
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="phone-pad"
                  textContentType="telephoneNumber"
                  autoComplete="tel"
                  returnKeyType="send"
                  placeholder={countryCode === "+86" ? "请输入 11 位手机号" : "请输入手机号"}
                  value={phone}
                  editable={!busy}
                  onChangeText={(value) => { setError(null); setPhone(value); }}
                  onSubmitEditing={requestPhoneCode}
                  error={error}
                />
                <Button
                  label={cooldown > 0 ? "输入已收到的验证码" : "发送短信验证码"}
                  size="lg"
                  disabled={!phone.trim()}
                  loading={pending === "send"}
                  onPress={requestPhoneCode}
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
  countryStrip: { gap: spacing.xs, paddingVertical: 2 },
  countryChip: {
    paddingHorizontal: spacing.m,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth
  },
  countryChipText: { ...typeScale.footnote, fontWeight: "500" },
  code: { letterSpacing: 3, fontSize: 18, fontVariant: ["tabular-nums"] },
  codeActions: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }
});
