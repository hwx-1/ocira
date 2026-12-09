import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { SITE_NAME } from "@/lib/site";

const PRODUCT_LINKS = [
  { href: "/app", label: "工作台" },
  { href: "/download", label: "下载桌面端" },
  { href: "/login", label: "登录 / 注册" }
];

const LEGAL_LINKS = [
  { href: "/privacy", label: "隐私政策" },
  { href: "/terms", label: "服务条款" }
];

/** 官网页脚：产品与法律导航 + 模型服务合规公示位 */
export function SiteFooter() {
  return (
    <footer className="mt-8 border-t border-border">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-12 md:grid-cols-12">
        <div className="space-y-2 md:col-span-6">
          <div className="flex items-center gap-2 text-body text-foreground">
            <ShieldCheck className="h-4 w-4" />
            <span className="font-semibold">{SITE_NAME}</span>
            <span className="text-muted-foreground">· 多模型协同大脑与本机执行引擎</span>
          </div>
          <p className="max-w-md text-caption leading-relaxed text-muted-foreground">
            合规公示：模型推理由第三方模型厂商或其授权网关提供，Ocira 仅负责路由、计量与审计；
            算力点计费与兑换规则见服务条款。权限隔离规范随桌面端一并提供。
          </p>
        </div>

        <nav aria-label="产品导航" className="space-y-2 md:col-span-3">
          <p className="text-caption font-medium text-foreground">产品</p>
          <ul className="space-y-1.5 text-caption text-muted-foreground">
            {PRODUCT_LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} className="hover:text-foreground">
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <nav aria-label="法律导航" className="space-y-2 md:col-span-3">
          <p className="text-caption font-medium text-foreground">法律与合规</p>
          <ul className="space-y-1.5 text-caption text-muted-foreground">
            {LEGAL_LINKS.map((l) => (
              <li key={l.href}>
                <Link href={l.href} className="hover:text-foreground">
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>

      <div className="border-t border-border">
        <p className="mx-auto max-w-6xl px-4 py-4 text-caption text-muted-foreground">
          © {new Date().getFullYear()} {SITE_NAME}. 保留所有权利。
        </p>
      </div>
    </footer>
  );
}
