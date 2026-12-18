import { NextRequest, NextResponse } from "next/server";
import { RELEASES_PAGE, fetchLatestRelease, normalizeMacArch, pickAsset } from "@/lib/releases";

/**
 * 桌面安装包「永远最新版」下载入口。
 *
 * GET /api/download?platform=mac|windows[&arch=arm64|x64]
 * 服务端查询 GitHub 最新 Release（缓存 10 分钟），302 跳转到对应安装包资产：
 *   mac     → *.dmg（按芯片选择 Apple Silicon / Intel；旧版 universal 仍兼容）
 *   windows → *-setup.exe（NSIS 安装向导）
 * GitHub API 不可用时兜底跳转 Release 列表页，保证按钮永远可点。
 * 发新版无需改动官网：tauri-action 发布 Release 后此入口自动指向新资产。
 */
export async function GET(req: NextRequest) {
  const platform = (req.nextUrl.searchParams.get("platform") || "").toLowerCase();
  if (!["mac", "macos", "darwin", "win", "windows"].includes(platform)) {
    return NextResponse.redirect(RELEASES_PAGE, 302);
  }
  const release = await fetchLatestRelease();
  const arch = normalizeMacArch(req.nextUrl.searchParams.get("arch"));
  const asset = release ? pickAsset(release.assets, platform, arch) : undefined;
  return NextResponse.redirect(asset?.browser_download_url ?? RELEASES_PAGE, 302);
}
