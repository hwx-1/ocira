"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, LogOut, UserRound } from "lucide-react";
import type { CloudUserProfile } from "@myagent/protocol-sdk";
import { cloudApi, ensureAccessToken } from "@/lib/cloud-api";
import { clearCloudSession, loadCloudSession, notifyCloudSessionChanged } from "@/lib/cloud-session";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/** 账号（云端模式）：一个账号通 Web / 桌面 / 手机，无需任何设备接入。登录 / 注册统一在 /login 完成。 */
export function AccountPanel() {
  const [user, setUser] = useState<CloudUserProfile | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAccountState = useCallback(async () => {
    const session = loadCloudSession();
    if (!session) {
      setUser(null);
      return;
    }
    setUser(session.user);
    try {
      setUser(await cloudApi.me(await ensureAccessToken()));
    } catch {
      /* 网络瞬断保持本地会话展示 */
    }
  }, []);

  useEffect(() => {
    void loadAccountState();
  }, [loadAccountState]);

  const handleLogout = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const session = loadCloudSession();
      if (session) await cloudApi.logout(session.refreshToken).catch(() => undefined);
    } finally {
      clearCloudSession();
      setUser(null);
      notifyCloudSessionChanged(); // 工作台门禁据此回到访客态
      setBusy(false);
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
          <Button variant="outline" size="sm" onClick={() => void handleLogout()} disabled={busy} className="gap-1.5">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogOut className="h-3.5 w-3.5" />}
            退出登录
          </Button>
        </CardContent>
      </Card>

      <p className="text-caption text-muted-foreground">
        同一账号可在网页、桌面端与手机端登录使用，对话记录与额度三端互通。读写本地文件、执行终端命令仅桌面端提供。
      </p>
    </div>
  );
}
