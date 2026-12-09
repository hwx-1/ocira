import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="font-mono text-caption text-muted-foreground">404</p>
      <h1 className="text-title-sm font-semibold">页面不存在</h1>
      <p className="text-body text-muted-foreground">链接可能已失效，或地址输入有误。</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button asChild>
          <Link href="/">返回官网首页</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link href="/app">进入工作台</Link>
        </Button>
      </div>
    </main>
  );
}
