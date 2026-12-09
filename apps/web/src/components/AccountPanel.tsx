"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bell, Check, Copy, Laptop, Loader2, LogOut, Plus, Trash2, UserRound } from "lucide-react";
import type { CloudDevice, CloudPushSettings, CloudUserProfile } from "@myagent/protocol-sdk";
import { cloudApi, ensureAccessToken } from "@/lib/cloud-api";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged } from "@/lib/cloud-session";
import { webConfig } from "@/lib/app-config";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/**
 * 账号与设备（云端模式）：账号信息、引擎设备接入凭证、移动端离线推送渠道。
 * 登录 / 注册 / 重置密码统一在 /login 完成。
 */
export function AccountPanel() {
  const [user, setUser] = useState<CloudUserProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      /* 会话失效由工作台门禁处理 */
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

  useEffect(() => {
    void loadAccountState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(rpcErrorMessage(err, "操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = () =>
    run(async () => {
      const session = loadCloudSession();
      if (session) await cloudApi.logout(session.refreshToken).catch(() => undefined);
      clearCloudSession();
      setUser(null);
      setDevices([]);
      setIssuedToken(null);
      notifyCloudSessionChanged(); // 工作台门禁据此跳回登录页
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

  if (!user) {
    return (
      <div className="max-w-5xl mx-auto px-4 py-6">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <UserRound className="h-4 w-4" />
              尚未登录
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Button asChild size="sm">
              <Link href="/login">前往登录</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 space-y-4">
      {/* 账号信息 */}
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
            引擎设备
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
                「{issuedToken.deviceName}」的接入凭证仅展示这一次，请立即保存。在云端引擎（agent-daemon）启动时配置：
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
            <p className="text-caption text-muted-foreground">还没有设备。添加后把凭证配置到云端引擎（agent-daemon），即可远程派发任务与审批。</p>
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
    </div>
  );
}
