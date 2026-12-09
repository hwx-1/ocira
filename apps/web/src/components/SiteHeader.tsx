import Link from "next/link";
import { webConfig } from "@/lib/app-config";
import { Button } from "@/components/ui/button";

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-50 border-b border-border bg-background/90 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto flex items-center gap-3 px-4 py-3">
        <Link href="/" className="flex items-center gap-2.5" aria-label="Ocira 首页">
          <img src="/icon.png" alt="Ocira" className="h-7 w-7 rounded-lg" />
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight">Ocira</div>
            <div className="text-[10px] text-muted-foreground">
              {webConfig.mode === "personal" ? "Personal Dev" : "Cloud Edition"}
            </div>
          </div>
        </Link>

        <nav aria-label="官网导航" className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="ghost" asChild className="h-8 rounded-full text-caption">
            <Link href="/download">下载</Link>
          </Button>
          <Button size="sm" variant="ghost" asChild className="h-8 rounded-full text-caption">
            <Link href="/login">登录</Link>
          </Button>
          <Button size="sm" asChild className="h-8 rounded-full text-caption">
            <Link href="/app">进入工作台</Link>
          </Button>
        </nav>
      </div>
    </header>
  );
}
