"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Bell,
  Copy,
  Check,
  Github,
  Globe,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  Mail,
  MonitorSmartphone,
  Plus,
  Trash2,
  UserRound
} from "lucide-react";
import type { CloudDevice, CloudPushSettings, CloudUserProfile } from "@myagent/protocol-sdk";
import { cloudApi, ensureAccessToken, startOAuth } from "@/lib/cloud-api";
import {
  clearCloudSession,
  loadCloudSession,
  saveCloudSession,
  type ConnMode
} from "@/lib/cloud-session";
import { webConfig } from "@/lib/app-config";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface AccountPanelProps {
  connMode: ConnMode;
  onConnModeChange: (mode: ConnMode) => void;
}

type AuthView = "login" | "register" | "verify" | "reset";

/**
 * 账号与设备（商业化云端模式）：
 * 注册 / 邮箱验证码激活 / 登录 / GitHub & Google OAuth；
 * 设备注册（生成桌面 Daemon 接入凭证）与移动端离线推送渠道配置。
 */
export function AccountPanel({ connMode, onConnModeChange }: AccountPanelProps) {
  const [user, setUser] = useState<CloudUserProfile | null>(null);
  const [view, setView] = useState<AuthView>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [devices, setDevices] = useState<CloudDevice[]>([]);
  const [newDeviceName, setNewDeviceName] = useState("");
  const [newDevicePlatform, setNewDevicePlatform] = useState<"macos" | "windows" | "linux">("macos");
  const [issuedToken, setIssuedToken] = useState<{ deviceName: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const [push, setPush] = useState<CloudPushSettings>({});
  const [pushSaved, setPushSaved] = useState(false);

  const refreshDevices = useCallback(async () => {
    try {
      const token = await ensureAccessToken();
      const { devices } = await cloudApi.listDevices(token);
      setDevices(devices);
    } catch {
      /* 会话失效由全局事件处理 */
    }
  }, []);

  const loadAccountState = useCallback(async () => {
    const session = loadCloudSession();
    if (!session) {
      setUser(null);
      return;
    }
    setUser(session.user);
    try {
      const token = await ensureAccessToken();
      setUser(await cloudApi.me(token));
      const [{ devices }, settings] = await Promise.all([cloudApi.listDevices(token), cloudApi.getPushSettings(token)]);
      setDevices(devices);
      setPush(settings);
    } catch {
      /* 网络瞬断保持本地会话展示 */
    }
  }, []);

  // OAuth 回跳兑换：?otc=xxx#account → 换会话后清掉 URL 参数
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const otc = params.get("otc");
    if (otc) {
      params.delete("otc");
      const query = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
      void (async () => {
        setBusy(true);
        try {
          const session = await cloudApi.exchangeOAuth(otc, "Web 工作台");
          saveCloudSession(session);
          setUser(session.user);
          setNotice("第三方账号登录成功");
          await loadAccountState();
        } catch (err) {
          setError(rpcErrorMessage(err, "OAuth 登录兑换失败，请重试"));
        } finally {
          setBusy(false);
        }
      })();
    } else {
      void loadAccountState();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(rpcErrorMessage(err, "操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = () =>
    run(async () => {
      await cloudApi.register({ email, password, displayName: displayName || undefined });
      setView("verify");
      setNotice("验证码已发送：生产环境请查收邮件；开发模式查看 cloud-relay 控制台输出");
    });

  const handleVerify = () =>
    run(async () => {
      const session = await cloudApi.verifyEmail(email, code);
      saveCloudSession(session);
      setUser(session.user);
      setNotice("邮箱验证成功，已自动登录");
      await loadAccountState();
    });

  const handleLogin = () =>
    run(async () => {
      const session = await cloudApi.login({ email, password, deviceName: "Web 工作台" });
      saveCloudSession(session);
      setUser(session.user);
      await loadAccountState();
    });

  const handleResend = () =>
    run(async () => {
      await cloudApi.resendCode(email);
      setNotice("验证码已重新发送");
    });

  const handleForgot = () =>
    run(async () => {
      await cloudApi.forgotPassword(email);
      setNotice("若该邮箱已注册，重置验证码已发送，10 分钟内有效");
    });

  const handleReset = () =>
    run(async () => {
      await cloudApi.resetPassword(email, code, password);
      setCode("");
      setPassword("");
      setView("login");
      setNotice("密码已重置，所有设备已下线，请用新密码登录");
    });

  const handleLogout = () =>
    run(async () => {
      const session = loadCloudSession();
      if (session) await cloudApi.logout(session.refreshToken).catch(() => undefined);
      clearCloudSession();
      setUser(null);
      setDevices([]);
      setIssuedToken(null);
      onConnModeChange(connMode); // 触发客户端重建回到未登录态
    });

  const handleCreateDevice = () =>
    run(async () => {
      const token = await ensureAccessToken();
      const result = await cloudApi.createDevice(token, {
        deviceName: newDeviceName.trim() || "我的桌面电脑",
        platform: newDevicePlatform
      });
      setIssuedToken({ deviceName: result.device.deviceName, token: result.deviceToken });
      setNewDeviceName("");
      await refreshDevices();
    });

  const handleDeleteDevice = (id: string) =>
    run(async () => {
      const token = await ensureAccessToken();
      await cloudApi.deleteDevice(token, id);
      await refreshDevices();
    });

  const handleSavePush = () =>
    run(async () => {
      const token = await ensureAccessToken();
      const cleaned: CloudPushSettings = {
        barkKey: push.barkKey?.trim() || undefined,
        telegramChatId: push.telegramChatId?.trim() || undefined,
        feishuWebhook: push.feishuWebhook?.trim() || undefined
      };
      await cloudApi.savePushSettings(token, cleaned);
      setPush(cleaned);
      setPushSaved(true);
      setTimeout(() => setPushSaved(false), 2000);
    });

  const copyToken = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* 剪贴板不可用时用户可手动选择复制 */
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 space-y-4">
      {/* 连接模式 */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4" />
            连接模式
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              variant={connMode === "local" ? "default" : "outline"}
              size="sm"
              onClick={() => onConnModeChange("local")}
              className="gap-1.5"
            >
              <Laptop className="h-3.5 w-3.5" />
              本地直连（同一网络 / Tailscale）
            </Button>
            <Button
              variant={connMode === "cloud" ? "default" : "outline"}
              size="sm"
              onClick={() => onConnModeChange("cloud")}
              className="gap-1.5"
            >
              <Globe className="h-3.5 w-3.5" />
              云端中继（4G/5G 远程控制）
            </Button>
          </div>
          <p className="text-caption text-muted-foreground leading-relaxed">
            云端模式下，手机与桌面通过云端中继（{webConfig.cloudApiUrl}）打通：桌面 Daemon 主动出站连接中继，
            手机浏览器登录同一账号即可远程派发任务与审批，无需公网 IP 或内网穿透。
          </p>
        </CardContent>
      </Card>

      {/* 未登录：注册 / 登录 / 验证 */}
      {!user && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <UserRound className="h-4 w-4" />
              {view === "register" ? "注册云端账号" : view === "verify" ? "验证邮箱" : view === "reset" ? "重置密码" : "登录云端账号"}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 max-w-md">
            {(view === "login" || view === "register") && (
              <>
                <Input type="email" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="邮箱" />
                <Input
                  type="password"
                  placeholder="密码（8~128 位）"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-label="密码"
                />
                {view === "register" && (
                  <Input
                    placeholder="昵称（可选）"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    aria-label="昵称"
                  />
                )}
                <Button
                  onClick={view === "register" ? handleRegister : handleLogin}
                  disabled={busy || !email || !password}
                  className="w-full gap-1.5"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : view === "register" ? <Mail className="h-4 w-4" /> : <KeyRound className="h-4 w-4" />}
                  {view === "register" ? "注册并发送验证码" : "登录"}
                </Button>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => startOAuth("github")} className="flex-1 gap-1.5">
                    <Github className="h-3.5 w-3.5" />
                    GitHub 登录
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => startOAuth("google")} className="flex-1 gap-1.5">
                    <Globe className="h-3.5 w-3.5" />
                    Google 登录
                  </Button>
                </div>
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    className="text-caption text-muted-foreground hover:text-foreground underline underline-offset-2"
                    onClick={() => {
                      setView(view === "register" ? "login" : "register");
                      setError(null);
                      setNotice(null);
                    }}
                  >
                    {view === "register" ? "已有账号？直接登录" : "没有账号？注册一个"}
                  </button>
                  {view === "login" && (
                    <button
                      type="button"
                      className="text-caption text-muted-foreground hover:text-foreground underline underline-offset-2"
                      onClick={() => {
                        setView("reset");
                        setError(null);
                        setNotice(null);
                      }}
                    >
                      忘记密码？
                    </button>
                  )}
                </div>
              </>
            )}
            {view === "reset" && (
              <>
                <Input type="email" placeholder="注册邮箱" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="注册邮箱" />
                <Button variant="outline" onClick={handleForgot} disabled={busy || !email} className="w-full gap-1.5">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
                  发送重置验证码
                </Button>
                <Input
                  placeholder="6 位验证码"
                  value={code}
                  maxLength={6}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  aria-label="重置验证码"
                />
                <Input
                  type="password"
                  placeholder="新密码（8~128 位）"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-label="新密码"
                />
                <Button onClick={handleReset} disabled={busy || code.length !== 6 || password.length < 8 || !email} className="w-full gap-1.5">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  重置密码
                </Button>
                <button
                  type="button"
                  className="text-caption text-muted-foreground hover:text-foreground underline underline-offset-2"
                  onClick={() => {
                    setView("login");
                    setError(null);
                    setNotice(null);
                  }}
                >
                  返回登录
                </button>
              </>
            )}
            {view === "verify" && (
              <>
                <p className="text-caption text-muted-foreground">
                  验证码已发送至 <span className="font-medium text-foreground">{email}</span>，10 分钟内有效。
                </p>
                <Input
                  placeholder="6 位验证码"
                  value={code}
                  maxLength={6}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  aria-label="邮箱验证码"
                />
                <Button onClick={handleVerify} disabled={busy || code.length !== 6} className="w-full gap-1.5">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                  验证并登录
                </Button>
                <div className="flex gap-3">
                  <button type="button" className="text-caption text-muted-foreground hover:text-foreground underline underline-offset-2" onClick={handleResend}>
                    重新发送
                  </button>
                  <button type="button" className="text-caption text-muted-foreground hover:text-foreground underline underline-offset-2" onClick={() => setView("register")}>
                    返回修改
                  </button>
                </div>
              </>
            )}
            {error && <p className="text-caption text-red-600">{error}</p>}
            {notice && <p className="text-caption text-emerald-700">{notice}</p>}
          </CardContent>
        </Card>
      )}

      {/* 已登录：账号信息 */}
      {user && (
        <>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <UserRound className="h-4 w-4" />
                账号信息
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap items-center gap-3">
              <div className="flex-1 min-w-[200px]">
                <div className="text-sm font-medium">{user.displayName}</div>
                <div className="text-caption text-muted-foreground">{user.email}</div>
              </div>
              <Badge variant={user.emailVerified ? "success" : "warning"}>
                {user.emailVerified ? "邮箱已验证" : "邮箱未验证"}
              </Badge>
              <Button variant="outline" size="sm" onClick={handleLogout} disabled={busy} className="gap-1.5">
                <LogOut className="h-3.5 w-3.5" />
                退出登录
              </Button>
            </CardContent>
          </Card>

          {/* 设备管理 */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Laptop className="h-4 w-4" />
                桌面设备
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Input
                  placeholder="设备名称，如：家里的工作站"
                  value={newDeviceName}
                  onChange={(e) => setNewDeviceName(e.target.value)}
                  className="flex-1 min-w-[180px]"
                  aria-label="设备名称"
                />
                <select
                  value={newDevicePlatform}
                  onChange={(e) => setNewDevicePlatform(e.target.value as typeof newDevicePlatform)}
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  aria-label="设备平台"
                >
                  <option value="macos">macOS</option>
                  <option value="windows">Windows</option>
                  <option value="linux">Linux</option>
                </select>
                <Button onClick={handleCreateDevice} disabled={busy} size="sm" className="gap-1.5 h-9">
                  <Plus className="h-3.5 w-3.5" />
                  添加设备
                </Button>
              </div>

              {issuedToken && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 p-3 space-y-2">
                  <p className="text-caption font-medium text-amber-800 dark:text-amber-300">
                    「{issuedToken.deviceName}」的接入凭证仅展示这一次，请立即保存。在桌面端启动 Daemon 时配置：
                  </p>
                  <code className="block break-all rounded bg-background/80 border border-border p-2 text-xs">
                    CLOUD_RELAY_URL={webConfig.cloudApiUrl} CLOUD_DEVICE_TOKEN={issuedToken.token}
                  </code>
                  <Button variant="outline" size="sm" onClick={() => void copyToken(`CLOUD_RELAY_URL=${webConfig.cloudApiUrl}\nCLOUD_DEVICE_TOKEN=${issuedToken.token}`)} className="gap-1.5">
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? "已复制" : "复制配置"}
                  </Button>
                </div>
              )}

              {devices.length === 0 && (
                <p className="text-caption text-muted-foreground">还没有设备。添加后把凭证配置到桌面 Daemon，即可从手机远程控制。</p>
              )}
              <ul className="space-y-2">
                {devices.map((device) => (
                  <li key={device.id} className="flex items-center gap-3 rounded-lg border border-border p-2.5">
                    <span className={`h-2 w-2 rounded-full shrink-0 ${device.online ? "bg-emerald-500" : "bg-zinc-400"}`} />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{device.deviceName}</div>
                      <div className="text-caption text-muted-foreground">
                        {device.platform} · {device.online ? "在线" : device.lastOnlineAt ? `最后在线 ${new Date(device.lastOnlineAt).toLocaleString()}` : "从未上线"}
                      </div>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => handleDeleteDevice(device.id)} disabled={busy} aria-label={`删除设备 ${device.deviceName}`}>
                      <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  </li>
                ))}
              </ul>
              {error && <p className="text-caption text-red-600">{error}</p>}
            </CardContent>
          </Card>

          {/* 推送设置 */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Bell className="h-4 w-4" />
                手机离线推送（审批秒级唤醒）
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 max-w-md">
              <p className="text-caption text-muted-foreground leading-relaxed">
                高危操作挂起等待审批、且你没有任何在线客户端时，中继会向以下渠道推送通知，点击直达审批中心。
              </p>
              <Input
                placeholder="Bark Key（iOS Bark App）"
                value={push.barkKey ?? ""}
                onChange={(e) => setPush((p) => ({ ...p, barkKey: e.target.value }))}
                aria-label="Bark Key"
              />
              <Input
                placeholder="Telegram Chat ID（需服务端配置 Bot Token）"
                value={push.telegramChatId ?? ""}
                onChange={(e) => setPush((p) => ({ ...p, telegramChatId: e.target.value }))}
                aria-label="Telegram Chat ID"
              />
              <Input
                placeholder="飞书群机器人 Webhook URL"
                value={push.feishuWebhook ?? ""}
                onChange={(e) => setPush((p) => ({ ...p, feishuWebhook: e.target.value }))}
                aria-label="飞书 Webhook"
              />
              <Button onClick={handleSavePush} disabled={busy} size="sm" className="gap-1.5">
                {pushSaved ? <Check className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
                {pushSaved ? "已保存" : "保存推送设置"}
              </Button>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}