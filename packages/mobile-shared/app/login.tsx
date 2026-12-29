import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSheetExit } from "@/navigation/useSheetExit";
import { openBrowserAsync } from "expo-web-browser";
import { Globe } from "lucide-react-native";
import { GitHubIcon, GoogleIcon } from "@/components/BrandIcons";
import { LoginLanding, VerificationCode } from "@/account/LoginLanding";
import { Letter, Phone } from "@/components/OciraIcons";
import { Appear, Button, Field, PressableScale, Screen, Sheet } from "@/components/ui";
import type { OAuthProvider } from "@/network/cloud-api";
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
} from "@/account/login-flow";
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
  const [provider, setProvider] = useState<OAuthProvider>();
  const [expired, setExpired] = useState(false);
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
      if (theme.monochrome && action === "verify" && /过期|失效|expired/i.test(message)) {
        Keyboard.dismiss();
        setExpired(true);
        setCode("");
      } else if (message !== "已取消授权") setError(message);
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
    setExpired(false);
    setPanel(next);
    setVisible(true);
  };

  const close = () => {
    Keyboard.dismiss();
    setVisible(false);
    setError(null);
    setCode("");
  };

  const oauthExit = useSheetExit(() => setProvider(undefined));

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
      <LoginLanding footer={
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
              <Text style={[styles.legal, { color: theme.accent, fontWeight: "600" }, theme.monochrome && styles.legalLink]}>服务条款</Text>
            </PressableScale>
            <Text style={[styles.legal, { color: theme.textSecondary }]}>和</Text>
            <PressableScale accessibilityRole="link" disabled={busy} onPress={() => showPolicy("privacy")} style={styles.link}>
              <Text style={[styles.legal, { color: theme.accent, fontWeight: "600" }, theme.monochrome && styles.legalLink]}>隐私政策</Text>
            </PressableScale>
          </View>
        </View>
      }>
        <View style={styles.methods}>
          <Button
            size="lg"
            icon={Letter}
            label={resumeEmail ? "继续邮箱验证" : "使用邮箱继续"}
            onPress={() => open(resumeEmail ? "code" : "email", "email")}
            disabled={busy}
          />
          <Button
            size="lg"
            variant="secondary"
            icon={Phone}
            label={resumePhone ? "继续手机号验证" : "使用手机号继续"}
            onPress={() => open(resumePhone ? "code" : "phone", "phone")}
            disabled={busy}
          />
          {configured.length > 0 ? (
            <Appear style={styles.oauthWrap} offset={4}>
              <View style={styles.oauthDivider}>
                <View style={[styles.oauthLine, { backgroundColor: theme.border }]} />
                <Text style={[styles.oauthDividerText, { color: theme.textTertiary }]}>其他登录方式</Text>
                <View style={[styles.oauthLine, { backgroundColor: theme.border }]} />
              </View>
              <View style={styles.row}>
                {configured.map(({ id, name }) => (
                  <PressableScale
                    key={id}
                    accessibilityLabel={`使用 ${name} 登录`}
                    accessibilityState={{ busy: pending === id, disabled: busy }}
                    disabled={busy}
                    onPress={() => theme.monochrome ? setProvider(id) : void run(id, () => loginWithProvider(id))}
                    containerStyle={styles.providerContainer}
                    style={[
                      styles.provider,
                      {
                        backgroundColor: theme.bgElevated,
                        borderColor: theme.borderStrong,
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
      </LoginLanding>

      <Sheet art="privacy" centered title="继续登录 Ocira？" visible={!!provider} onClose={() => setProvider(undefined)} onDismiss={oauthExit.onDismiss}>
        <ScrollView contentContainerStyle={styles.sheet}>
          <Text style={[styles.detail, { color: theme.textSecondary }]}>将在系统浏览器中打开 {configured.find(item => item.id === provider)?.name} 授权页面。完成后会返回 Ocira。</Text>
          <Button label="继续" onPress={() => { if (provider) oauthExit.leave(() => void run(provider, () => loginWithProvider(provider))); }} />
          <Button label="取消" variant="ghost" onPress={() => setProvider(undefined)} />
        </ScrollView>
      </Sheet>
      <Sheet centered={expired} art={panel === "code" ? "key" : panel === "server" ? "privacy" : panel === "phone" ? "phone" : "mail"} visible={visible} dismissible={!busy} onClose={() => { if (!locked.current) close(); }} title={expired ? "验证码已失效" : title}>
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.sheet}>
          <Appear key={`${panel}-${channel}`} offset={4} style={styles.step}>
            {expired ? <>
              <Text style={[styles.detail, { color: theme.textSecondary }]}>请重新获取验证码，再完成登录。</Text>
              <Button label={cooldown > 0 ? cooldown + " 秒后重发" : "重新获取验证码"} disabled={cooldown > 0 || busy} onPress={() => { setExpired(false); requestActiveCode(); }} />
              <Button label="更换账号" variant="ghost" onPress={() => open(channel)} />
            </> : panel === "code" ? (
              <>
                <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: theme.textSecondary }]}>
                  验证码已发至 {codeTargetDisplay}
                </Text>
                <VerificationCode label={channel === "phone" ? "短信验证码" : "邮箱验证码"}
                  code={code} busy={busy} error={error} onSubmit={verify}
                  onChange={value => { setError(null); setCode(loginDigits(value)); }} />
                <Button
                  label="登录"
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
                  icon={Letter}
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
                  icon={Phone}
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
  subtitle: { fontSize: 15, lineHeight: 22, textAlign: "center" },
  methods: { gap: spacing.m },
  oauthWrap: { gap: spacing.m, marginTop: 4 },
  oauthDivider: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  oauthLine: { flex: 1, height: StyleSheet.hairlineWidth },
  oauthDividerText: { ...typeScale.caption, fontWeight: "400" },
  row: { flexDirection: "row", gap: spacing.s },
  providerContainer: { flex: 1 },
  provider: {
    minHeight: 50,
    borderRadius: radius.pill,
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
  legalLink: { textDecorationLine: "underline" },
  legal: { ...typeScale.caption, fontWeight: "400" },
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
  codeActions: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }
});
