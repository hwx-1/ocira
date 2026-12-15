import { useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { Globe, KeyRound, Mail } from "lucide-react-native";
import { GitHubIcon, GoogleIcon } from "@/components/BrandIcons";
import { GlassBackdrop } from "@/components/GlassBackdrop";
import { AppMark, Appear, Banner, Button, Field, PressableScale, Screen } from "@/components/ui";
import type { OAuthProvider } from "@/lib/cloud-api";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, shadow, spacing, typeScale } from "@/theme/tokens";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_COOLDOWN_SECONDS = 60;

const PROVIDERS: Array<{ id: OAuthProvider; label: string }> = [
  { id: "google", label: "使用 Google 账户继续" },
  { id: "github", label: "使用 GitHub 账户继续" }
];

/** 第三方登录按钮：图标 + 文案居中，图标用各家的品牌图形 */
function MethodButton({
  icon,
  label,
  onPress,
  disabled
}: {
  icon: ReactNode;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { theme } = useTheme();
  const dark = theme.mode === "dark";
  return (
    <PressableScale
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      scaleTo={pressScale.subtle}
      style={[
        styles.methodBtn,
        {
          backgroundColor: dark ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.7)",
          borderColor: dark ? "rgba(255,255,255,0.14)" : "rgba(13,13,13,0.12)",
          opacity: disabled ? 0.45 : 1
        }
      ]}
    >
      {icon}
      <Text style={[styles.methodLabel, { color: theme.text }]} numberOfLines={1}>
        {label}
      </Text>
    </PressableScale>
  );
}

export default function LoginScreen() {
  const { theme } = useTheme();
  const { sendCode, login, loginWithProvider, api } = useSession();

  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [serverUrl, setServerUrl] = useState(() => api.getServerUrl());
  const [serverOpen, setServerOpen] = useState(false);
  const [serverDraft, setServerDraft] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [providers, setProviders] = useState<OAuthProvider[]>([]);

  const dark = theme.mode === "dark";
  const screenBg = dark ? "#14161a" : "#f3f5fb";
  const cardBg = dark ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.58)";
  const cardBorder = dark ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.75)";
  const fieldBg = dark ? "rgba(255,255,255,0.06)" : "rgba(255,255,255,0.72)";
  const fieldBorder = dark ? "rgba(255,255,255,0.14)" : "rgba(13,13,13,0.14)";
  const fieldStyle = { backgroundColor: fieldBg, borderColor: fieldBorder };

  // 云端配置了哪些第三方登录就展示哪些（未配置时不占位）
  useEffect(() => {
    let alive = true;
    void api
      .oauthProviders()
      .then((list) => {
        if (alive) setProviders(list.filter((item) => item.configured).map((item) => item.id));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, serverUrl]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const handleSendCode = async () => {
    const target = email.trim();
    if (!EMAIL_PATTERN.test(target)) {
      setError("请输入正确的邮箱地址");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sendCode(target);
      setStep("code");
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleProvider = async (provider: OAuthProvider) => {
    setBusy(true);
    setError(null);
    try {
      await loginWithProvider(provider);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveServer = async () => {
    if (busy) return;
    const before = api.getServerUrl();
    const ok = await api.setServerUrl(serverDraft);
    if (!ok) {
      setServerError("地址需以 http:// 或 https:// 开头");
      return;
    }
    const next = api.getServerUrl();
    if (next !== before) {
      setProviders([]);
      setCode("");
      setStep("email");
      setCooldown(0);
      setServerUrl(next);
    }
    setServerError(null);
    setError(null);
    setServerOpen(false);
  };

  const handleLogin = async () => {
    const target = code.trim();
    if (!/^\d{6}$/.test(target)) {
      setError("请输入 6 位数字验证码");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), target);
      // 登录成功后由根布局的登录门禁自动切回主界面
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const visibleProviders = PROVIDERS.filter((provider) => providers.includes(provider.id));

  return (
    <Screen style={{ backgroundColor: screenBg }}>
      <GlassBackdrop />
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Appear style={styles.cardWrap}>
            <View style={[styles.glassCard, { backgroundColor: cardBg, borderColor: cardBorder }, shadow("floating", theme)]}>
              <View style={styles.hero}>
                <AppMark size={52} />
                <Text style={[styles.title, { color: theme.text }]}>
                  {step === "code" ? "输入验证码" : "登录 ocira"}
                </Text>
                <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
                  {step === "code" ? `验证码已发送至 ${email.trim()}` : "一个账号通 Web、桌面端与手机端"}
                </Text>
              </View>

              {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

              <Appear key={step} offset={6}>
                {step === "email" ? (
                  <View style={styles.stepBody}>
                    <Field
                      label="邮箱地址"
                      icon={Mail}
                      value={email}
                      onChangeText={setEmail}
                      placeholder="you@example.com"
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="email-address"
                      textContentType="emailAddress"
                      returnKeyType="send"
                      onSubmitEditing={() => void handleSendCode()}
                      style={fieldStyle}
                    />
                    <Button
                      label="继续"
                      size="lg"
                      onPress={() => void handleSendCode()}
                      loading={busy}
                      disabled={!email.trim()}
                    />

                    {visibleProviders.length > 0 ? (
                      <>
                        <View style={styles.dividerRow}>
                          <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                          <Text style={[styles.dividerText, { color: theme.textTertiary }]}>或</Text>
                          <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                        </View>
                        <View style={styles.methodList}>
                          {visibleProviders.map((provider) => (
                            <MethodButton
                              key={provider.id}
                              label={provider.label}
                              disabled={busy}
                              onPress={() => void handleProvider(provider.id)}
                              icon={
                                provider.id === "google" ? (
                                  <GoogleIcon size={20} />
                                ) : (
                                  <GitHubIcon size={20} color={theme.text} />
                                )
                              }
                            />
                          ))}
                        </View>
                      </>
                    ) : null}
                  </View>
                ) : (
                  <View style={styles.stepBody}>
                    <Field
                      label="验证码"
                      icon={KeyRound}
                      value={code}
                      onChangeText={setCode}
                      placeholder="6 位数字"
                      keyboardType="number-pad"
                      maxLength={6}
                      autoFocus
                      returnKeyType="go"
                      onSubmitEditing={() => void handleLogin()}
                      style={fieldStyle}
                    />
                    <Button
                      label="登录"
                      size="lg"
                      onPress={() => void handleLogin()}
                      loading={busy}
                      disabled={code.trim().length < 6}
                    />
                    <Text style={[styles.hint, { color: theme.textTertiary }]}>
                      没收到邮件？先看看垃圾邮件 / 推广邮件；仍没有可 1 分钟后重新发送。
                    </Text>
                    <View style={styles.secondaryActions}>
                      <Button
                        label={cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
                        variant="ghost"
                        size="sm"
                        onPress={() => void handleSendCode()}
                        disabled={busy || cooldown > 0}
                      />
                      <Button
                        label="更换邮箱"
                        variant="ghost"
                        size="sm"
                        onPress={() => {
                          setStep("email");
                          setCode("");
                          setError(null);
                        }}
                        disabled={busy}
                      />
                    </View>
                  </View>
                )}
              </Appear>

              <Text style={[styles.legalFoot, { color: theme.textSecondary }]}>
                继续即表示同意《服务条款》与《隐私政策》
              </Text>
            </View>
          </Appear>

          {__DEV__ ? (
            <View style={styles.serverBlock}>
              <PressableScale
                accessibilityLabel="修改服务器地址"
                onPress={() => {
                  setServerDraft(api.getServerUrl());
                  setServerError(null);
                  setServerOpen((open) => !open);
                }}
                scaleTo={pressScale.subtle}
                style={styles.serverRow}
              >
                <Globe size={14} color={theme.textTertiary} />
                <Text style={[styles.serverText, { color: theme.textSecondary }]} numberOfLines={1}>
                  服务器 {api.getServerUrl()}
                </Text>
                <Text style={[styles.serverAction, { color: theme.text }]}>{serverOpen ? "收起" : "修改"}</Text>
              </PressableScale>

              {serverOpen ? (
                <View style={styles.serverForm}>
                  <Field
                    label="服务器地址"
                    value={serverDraft}
                    onChangeText={setServerDraft}
                    placeholder="https://relay.example.com"
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    error={serverError}
                    hint="仅开发调试可见；正式包固定使用云端网关"
                    style={fieldStyle}
                  />
                  <Button label="保存" size="sm" onPress={() => void handleSaveServer()} />
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    paddingHorizontal: spacing.l,
    paddingTop: spacing.m,
    paddingBottom: spacing.xxl,
    gap: spacing.m,
    flexGrow: 1,
    justifyContent: "center"
  },
  cardWrap: { width: "100%" },
  glassCard: {
    borderRadius: 28,
    borderWidth: StyleSheet.hairlineWidth,
    paddingTop: 22,
    paddingHorizontal: 20,
    paddingBottom: 16,
    gap: spacing.m
  },
  hero: { alignItems: "center", gap: spacing.s, paddingBottom: spacing.xs },
  title: { fontSize: 24, lineHeight: 30, fontWeight: "700", marginTop: spacing.xs },
  subtitle: { ...typeScale.footnote, textAlign: "center" },
  stepBody: { gap: spacing.m },
  dividerRow: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  dividerLine: { flex: 1, height: StyleSheet.hairlineWidth },
  dividerText: { ...typeScale.footnote },
  methodList: { gap: spacing.s },
  methodBtn: {
    minHeight: 48,
    borderRadius: radius.m + 2,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingHorizontal: spacing.m
  },
  methodLabel: { ...typeScale.body, fontWeight: "500" },
  hint: { ...typeScale.footnote, lineHeight: 19 },
  secondaryActions: { flexDirection: "row", justifyContent: "space-between" },
  legalFoot: { ...typeScale.caption, fontWeight: "400", textAlign: "center" },
  serverBlock: { gap: spacing.s, paddingHorizontal: spacing.xs },
  serverRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: spacing.s },
  serverText: { ...typeScale.footnote, flexShrink: 1 },
  serverAction: { ...typeScale.caption, fontWeight: "600" },
  serverForm: { gap: spacing.s }
});
