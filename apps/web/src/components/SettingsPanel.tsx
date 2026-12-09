"use client";

import { useCallback, useEffect, useState } from "react";
import { Cpu, Loader2, Monitor, Server } from "lucide-react";
import type { AccountOverview, CloudDevice } from "@myagent/protocol-sdk";
import type { AgentRpcClient } from "@/lib/cloud-client";
import type { FontSizePref, WebPrefs } from "@/lib/prefs";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface SettingsPanelProps {
  client: AgentRpcClient | null;
  connected: boolean;
  devices: CloudDevice[];
  selectedDeviceId: string | null;
  onSelectDevice: (deviceId: string) => void;
  prefs: WebPrefs;
  onSavePrefs: (prefs: WebPrefs) => void;
}

const FONT_SIZES: { value: FontSizePref; label: string }[] = [
  { value: "s", label: "紧凑" },
  { value: "m", label: "标准" },
  { value: "l", label: "宽松" }
];

/** 个人设置：偏好（字号 / 昵称 / 默认隔离）+ 云端设备切换 + 本地引擎用量 */
export function SettingsPanel({
  client,
  connected,
  devices,
  selectedDeviceId,
  onSelectDevice,
  prefs,
  onSavePrefs
}: SettingsPanelProps) {
  const [nickname, setNickname] = useState(prefs.nickname);
  const [overview, setOverview] = useState<AccountOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setNickname(prefs.nickname);
  }, [prefs.nickname]);

  const loadOverview = useCallback(async () => {
    if (!client || !connected) return;
    setLoadingOverview(true);
    setError(null);
    try {
      setOverview(await client.call<AccountOverview>("account.overview"));
    } catch (err) {
      setError(rpcErrorMessage(err, "读取引擎用量失败"));
    } finally {
      setLoadingOverview(false);
    }
  }, [client, connected]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const fmt = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : String(n));

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Monitor className="h-4 w-4" />
            个人偏好
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="pref-nickname" className="text-caption font-medium">
              昵称
            </label>
            <div className="flex gap-2">
              <Input
                id="pref-nickname"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                placeholder="用于工作台显示，可留空"
                className="max-w-xs"
              />
              <Button size="sm" variant="secondary" onClick={() => onSavePrefs({ ...prefs, nickname: nickname.trim() })}>
                保存
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="block text-caption font-medium">界面字号</span>
            <div className="flex gap-2">
              {FONT_SIZES.map((s) => (
                <Button
                  key={s.value}
                  size="sm"
                  variant={prefs.fontSize === s.value ? "default" : "secondary"}
                  onClick={() => onSavePrefs({ ...prefs, fontSize: s.value })}
                >
                  {s.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pref-isolation" className="block text-caption font-medium">
              新建任务默认隔离方式
            </label>
            <select
              id="pref-isolation"
              value={prefs.defaultIsolation}
              onChange={(e) => onSavePrefs({ ...prefs, defaultIsolation: e.target.value === "local" ? "local" : "worktree" })}
              className="h-9 rounded-lg border border-input bg-background px-3 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="worktree">隔离工作树（改动不污染主工作区）</option>
              <option value="local">直接在项目目录执行</option>
            </select>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Server className="h-4 w-4" />
            云端设备
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {devices.length === 0 ? (
            <p className="text-caption leading-relaxed text-muted-foreground">
              账号名下暂无设备。请在需要被远控的机器上启动云端引擎并完成设备接入。
            </p>
          ) : (
            devices.map((d) => (
              <div
                key={d.id}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${
                  d.id === selectedDeviceId ? "border-border-strong bg-muted" : "border-border bg-surface"
                }`}
              >
                <Cpu className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-caption font-medium">{d.deviceName}</div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {d.platform}
                    {d.lastOnlineAt ? ` · 最近在线 ${new Date(d.lastOnlineAt).toLocaleString()}` : ""}
                  </div>
                </div>
                <Badge variant={d.online ? "success" : "secondary"}>{d.online ? "在线" : "离线"}</Badge>
                {d.id === selectedDeviceId ? (
                  <Badge variant="secondary">当前</Badge>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => onSelectDevice(d.id)} className="h-7 px-2 text-caption">
                    切换
                  </Button>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2 flex flex-row items-center justify-between">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Cpu className="h-4 w-4" />
            当前设备引擎用量（近 30 天）
          </CardTitle>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadOverview()}
            disabled={!connected || loadingOverview}
            className="h-7 px-2 text-caption"
          >
            {loadingOverview ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "刷新"}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && <p className="text-caption text-destructive">{error}</p>}
          {!overview && !error && <p className="text-caption text-muted-foreground">连接云端引擎后展示本机真实用量。</p>}
          {overview && (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="text-[11px] text-muted-foreground">请求数</div>
                  <div className="text-sm font-semibold">{fmt(overview.usage30d.requests)}</div>
                </div>
                <div className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="text-[11px] text-muted-foreground">输入 Token</div>
                  <div className="text-sm font-semibold">{fmt(overview.usage30d.inputTokens)}</div>
                </div>
                <div className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="text-[11px] text-muted-foreground">输出 Token</div>
                  <div className="text-sm font-semibold">{fmt(overview.usage30d.outputTokens)}</div>
                </div>
                <div className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="text-[11px] text-muted-foreground">成功率</div>
                  <div className="text-sm font-semibold">{Math.round(overview.usage30d.successRate * 100)}%</div>
                </div>
              </div>
              <p className="text-caption text-muted-foreground">
                设备 {overview.device.name} · {overview.device.platform} · v{overview.device.version}；任务累计{" "}
                {overview.tasks.total} 个，进行中 {overview.tasks.active} 个，近 30 天完成 {overview.tasks.done30d} 个。
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
