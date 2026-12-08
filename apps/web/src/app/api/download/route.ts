import { NextRequest, NextResponse } from "next/server";

/**
 * 桌面安装包「永远最新版」下载入口。
 *
 * GET /api/download?platform=mac|windows
 * 服务端查询 GitHub 最新 Release（缓存 10 分钟），302 跳转到对应安装包资产：
 *   mac     → *.dmg（优先 universal 双架构）
 *   windows → *-setup.exe（NSIS 安装向导）
 * GitHub API 不可用时兜底跳转 Release 列表页，保证按钮永远可点。
 * 发新版无需改动官网：tauri-action 发布 Release 后此入口自动指向新资产。
 */

const REPO = "hwx-1/ocira";
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

async function fetchLatestAssets(): Promise<ReleaseAsset[]> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "myagent-web" },
    // 最新版查询走 Next 数据缓存：10 分钟内的重复点击不再打 GitHub API
    next: { revalidate: 600 }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const data = (await res.json()) as { assets?: ReleaseAsset[] };
  return data.assets ?? [];
}

function pickAsset(assets: ReleaseAsset[], platform: string): ReleaseAsset | undefined {
  if (platform === "mac" || platform === "macos" || platform === "darwin") {
    const dmgs = assets.filter((a) => a.name.endsWith(".dmg"));
    return dmgs.find((a) => a.name.includes("universal")) ?? dmgs[0];
  }
  if (platform === "win" || platform === "windows") {
    return assets.find((a) => a.name.endsWith("-setup.exe"));
  }
  return undefined;
}

export async function GET(req: NextRequest) {
  const platform = (req.nextUrl.searchParams.get("platform") || "").toLowerCase();
  if (!["mac", "macos", "darwin", "win", "windows"].includes(platform)) {
    return NextResponse.redirect(RELEASES_PAGE, 302);
  }
  try {
    const asset = pickAsset(await fetchLatestAssets(), platform);
    if (asset) {
      return NextResponse.redirect(asset.browser_download_url, 302);
    }
  } catch {
    // GitHub API 超时/限流：兜底到 Release 页，用户仍可手动下载
  }
  return NextResponse.redirect(RELEASES_PAGE, 302);
}