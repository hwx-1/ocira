import { useEffect, useRef, useState } from "react";
import { Animated, Easing, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { GitBranch, Globe, KeyRound, LogIn, Mail, Server } from "lucide-react-native";
import { AppMark, Appear, Banner, Button, Card, Field, PressableScale, Screen } from "@/components/ui";
import type { OAuthProvider } from "@/lib/cloud-api";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { motion, radius, spacing, typeScale } from "@/theme/tokens";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_COOLDOWN_SECONDS = 60;

/** 登录进度：两步走完，步骤条随阶段推进 */
function StepBar({ step }: { step: "email" | "code" }) {
  const { theme } = useTheme();
  const progress = useRef(new Animated.Value(step === "code" ? 1 : 0)).current;

  useEffect(() => {
    Animated.timing(progress, {
      toValue: step === "code" ? 1 : 0,
      duration: motion.base + 60,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false
    }).start();
  }, [progress, step]);

  const width = progress.interpolate({ inputRange: [0, 1], outputRange: ["50%", "100%"] });

  return (
    <View style={styles.stepWrap}>
      <View style={[styles.stepTrack, { backgroundColor: theme.bgActive }]}>
        <Animated.View style={[styles.stepFill, { backgroundColor: theme.accent, width }]} />
      </View>
      <View style={styles.stepLabels}>
        <Text style={[styles.stepLabel, { color: theme.text }]}>1 邮箱</Text>
        <Text style={[styles.stepLabel, { color: step === "code" ? theme.text : theme.textTertiary }]}>2 验证码</Text>
      </View>
    </View>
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
  const [serverOpen, setServerOpen] = useState(false);
  const [serverDraft, setServerDraft] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [providers, setProviders] = useState<OAuthProvider[]>([]);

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
  }, [api]);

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
    const ok = await api.setServerUrl(serverDraft);
    if (!ok) {
      setServerError("地址需以 http:// 或 https:// 开头");
      return;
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

  return (
    <Screen>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Appear style={styles.cardWrap}>
            <View
              style={[
                styles.glassCard,
                {
                  backgroundColor: theme.bgElevated,
                  borderColor: theme.border
                }
              ]}
            >
              <View style={styles.hero}>
                <AppMark size={56} />
                <Text style={[styles.title, { color: theme.text }]}>
                  {step === "code" ? "输入验证码" : "登录 ocira"}
                </Text>
                <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
                  {step === "code" ? `验证码已发送至 ${email.trim()}` : "一个账号通 Web、桌面端与手机端"}
                </Text>
              </View>

              {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

              <StepBar step={step} />

              {step === "email" ? (
                <>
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
                  />
                  <Button
                    label="继续"
                    size="lg"
                    onPress={() => void handleSendCode()}
                    loading={busy}
                    disabled={!email.trim()}
                  />
                </>
              ) : (
                <>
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
                  />
                  <Button
                    label="登录"
                    size="lg"
                    icon={LogIn}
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
                </>
              )}

              {providers.length > 0 && step === "email" ? (
                <View style={styles.oauthBlock}>
                  <View style={styles.dividerRow}>
                    <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                    <Text style={[styles.oauthHint, { color: theme.textTertiary }]}>或</Text>
                    <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                  </View>
                  {providers.includes("google") ? (
                    <Button
                      label="使用 Google 账户继续"
                      variant="secondary"
                      icon={Globe}
                      onPress={() => void handleProvider("google")}
                      disabled={busy}
                    />
                  ) : null}
                  {providers.includes("github") ? (
                    <Button
                      label="使用 GitHub 账户继续"
                      variant="secondary"
                      icon={GitBranch}
                      onPress={() => void handleProvider("github")}
                      disabled={busy}
                    />
                  ) : null}
                </View>
              ) : null}

              <Text style={[styles.legalFoot, { color: theme.textTertiary }]}>
                继续即表示同意《服务条款》与《隐私政策》
              </Text>
            </View>
          </Appear>

          {__DEV__ ? (
            <Appear delay={140}>
              <Card variant="plain" style={styles.serverCard}>
                <PressableScale
                  onPress={() => {
                    setServerDraft(api.getServerUrl());
                    setServerError(null);
                    setServerOpen((open) => !open);
                  }}
                >
                  <View style={styles.serverRow}>
                    <Server size={15} color={theme.textTertiary} />
                    <Text style={[styles.serverText, { color: theme.textSecondary }]} numberOfLines={1}>
                      服务器 {api.getServerUrl()}
                    </Text>
                    <Text style={[styles.serverAction, { color: theme.accent }]}>
                      {serverOpen ? "收起" : "修改"}
                    </Text>
                  </View>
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
                    />
                    <Button label="保存" size="sm" onPress={() => void handleSaveServer()} />
                  </View>
                ) : null}
              </Card>
            </Appear>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.l, gap: spacing.l, paddingTop: spacing.xl, paddingBottom: spacing.xxl, flexGrow: 1, justifyContent: "center" },
  cardWrap: { width: "100%" },
  glassCard: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.xl,
    gap: spacing.m
  },
  hero: { alignItems: "center", gap: spacing.s, paddingBottom: spacing.xs },
  title: { fontSize: 26, lineHeight: 32, fontWeight: "700", marginTop: spacing.xs },
  subtitle: { ...typeScale.footnote, textAlign: "center" },
  hint: { ...typeScale.footnote, lineHeight: 19 },
  oauthBlock: { gap: spacing.s, marginTop: spacing.xs },
  dividerRow: { flexDirection: "row", alignItems: "center", gap: spacing.m, marginVertical: spacing.xs },
  dividerLine: { flex: 1, height: StyleSheet.hairlineWidth },
  oauthHint: { ...typeScale.caption, textAlign: "center" },
  legalFoot: { ...typeScale.caption, fontWeight: "400", textAlign: "center", marginTop: spacing.xs },
  serverCard: { gap: spacing.s, paddingVertical: spacing.m },
  serverRow: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  serverText: { ...typeScale.footnote, flex: 1 },
  serverAction: { ...typeScale.caption, fontWeight: "600" },
  serverForm: { gap: spacing.s, paddingTop: spacing.xs },
  secondaryActions: { flexDirection: "row", justifyContent: "space-between" },
  stepWrap: { gap: spacing.s },
  stepTrack: { height: 4, borderRadius: radius.pill, overflow: "hidden" },
  stepFill: { height: 4, borderRadius: radius.pill },
  stepLabels: { flexDirection: "row", justifyContent: "space-between" },
  stepLabel: { ...typeScale.caption, fontWeight: "600" }
});
