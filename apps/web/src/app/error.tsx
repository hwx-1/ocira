"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-title-sm font-semibold">页面加载失败</h1>
      <p className="text-body text-muted-foreground">
        {error.message || "渲染过程中出现异常"}。可以重试，或返回首页。
      </p>
      {error.digest && <p className="font-mono text-caption text-muted-foreground">错误标识：{error.digest}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button onClick={() => reset()}>重试</Button>
        <Button variant="outline" asChild>
          <Link href="/">返回官网首页</Link>
        </Button>
      </div>
    </main>
  );
}
