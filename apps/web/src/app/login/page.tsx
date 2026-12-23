"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, Loader2 } from "lucide-react";
import { formatCloudPhone, type CloudSession } from "@myagent/protocol-sdk";
import { AuthPanel } from "@/components/AuthPanel";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cloudApi } from "@/lib/cloud-api";
import { loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import { rpcErrorMessage } from "@/lib/workspace-tabs";

function LoginContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const desktopFlowId = searchParams.get("desktop_flow")?.trim() || "";
  const [existing, setExisting] = useState<CloudSession | null>(null);
  const [switchAccount, setSwitchAccount] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const saved = loadCloudSession();
    if (!desktopFlowId && saved) {
      router.replace("/app");
      return;
    }
    setExisting(saved);
  }, [desktopFlowId, router]);

  const finishDesktopAuth = async (accessToken?: string) => {
    setBusy(true);
    setError(null);
    try {
      await cloudApi.completeDesktopFlow(desktopFlowId, accessToken);
      router.replace("/auth/desktop-done");
    } catch (err) {
      setError(rpcErrorMessage(err, "桌面端授权失败，请回到桌面端重新发起登录"));
      setBusy(false);
    }
  };

  if (desktopFlowId && existing && !switchAccount) {
    const accountLabel = existing.user.email || (existing.user.phone ? formatCloudPhone(existing.user.phone) : existing.user.displayName);
    return (
      <div className="space-y-5 text-center">
        <div className="flex flex-col items-center">
          <img src="/icon.png" alt="Ocira" className="h-14 w-14 rounded-2xl" />
          <h1 className="mt-4 text-title-sm font-semibold">授权 Ocira 桌面端</h1>
          <p className="mt-1.5 text-caption text-muted-foreground">
            使用当前已登录账号授权桌面端继续使用
          </p>
        </div>

        <div className="rounded-lg border border-border bg-secondary/50 px-4 py-3 text-left">
          <div className="text-sm font-medium text-foreground">{existing.user.displayName || "云端用户"}</div>
          <div className="mt-0.5 truncate text-caption text-muted-foreground">{accountLabel}</div>
        </div>

        <div className="space-y-2">
          <Button
            onClick={() => void finishDesktopAuth()}
            disabled={busy}
            className="w-full gap-2"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            确认授权桌面端
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setError(null);
              setSwitchAccount(true);
            }}
            className="w-full"
          >
            使用其他账号登录
          </Button>
        </div>

        {error && <p className="text-caption text-red-600" role="alert">{error}</p>}
      </div>
    );
  }

  return (
    <AuthPanel
      desktopFlowId={desktopFlowId || undefined}
      title={desktopFlowId ? "登录并授权桌面端" : undefined}
      subtitle={desktopFlowId ? "完成邮箱、手机号或第三方登录后将自动返回 Ocira 桌面端" : undefined}
      onSuccess={async (session) => {
        saveCloudSession(session);
        if (desktopFlowId) {
          await cloudApi.completeDesktopFlow(desktopFlowId, session.accessToken);
          router.replace("/auth/desktop-done");
          return;
        }
        router.replace("/app");
      }}
    />
  );
}

export default function LoginPage() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-12">
      <Card className="w-full max-w-sm">
        <CardContent className="p-6">
          <Suspense fallback={<div className="py-12 text-center text-caption text-muted-foreground">加载中…</div>}>
            <LoginContent />
          </Suspense>
        </CardContent>
      </Card>

      <Link href="/" className="mt-6 text-caption text-muted-foreground hover:text-foreground">
        返回官网
      </Link>
    </div>
  );
}
