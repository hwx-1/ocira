import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, CheckCircle2 } from "lucide-react";

export const metadata: Metadata = {
  title: "授权完成 — Ocira",
  robots: { index: false, follow: false }
};

export default async function DesktopAuthDonePage({
  searchParams
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const failed = error === "1";

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-8 text-center">
        <img src="/icon.png" alt="Ocira" className="mx-auto h-12 w-12 rounded-2xl" />
        {failed ? (
          <>
            <AlertTriangle className="mx-auto mt-5 h-6 w-6 text-amber-600" />
            <h1 className="mt-3 text-title-sm font-semibold">授权未完成</h1>
            <p className="mt-2 text-caption text-muted-foreground">
              浏览器授权失败或已过期，请回到 Ocira 桌面端重新发起登录。
            </p>
          </>
        ) : (
          <>
            <CheckCircle2 className="mx-auto mt-5 h-6 w-6 text-emerald-600" />
            <h1 className="mt-3 text-title-sm font-semibold">授权完成</h1>
            <p className="mt-2 text-caption text-muted-foreground">可以关闭本页面，回到 Ocira 桌面端继续。</p>
          </>
        )}
      </div>

      <Link href="/" className="mt-6 text-caption text-muted-foreground hover:text-foreground">
        返回官网
      </Link>
    </div>
  );
}
