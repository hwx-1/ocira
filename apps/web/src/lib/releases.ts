/** 桌面安装包来源：GitHub 最新 Release（发新版无需改官网，下载入口与下载页都指向最新资产） */
export const REPO = "hwx-1/ocira";

export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface LatestRelease {
  tag: string;
  publishedAt: string | null;
  url: string;
  assets: ReleaseAsset[];
}

/** GitHub API 不可用（限流 / 超时）时返回 null，调用方各自兜底 */
export async function fetchLatestRelease(): Promise<LatestRelease | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "myagent-web" },
      // 最新版查询走 Next 数据缓存：10 分钟内的重复请求不再打 GitHub API
      next: { revalidate: 600 },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      tag_name?: string;
      published_at?: string;
      html_url?: string;
      assets?: ReleaseAsset[];
    };
    if (!data.tag_name) return null;
    return {
      tag: data.tag_name,
      publishedAt: data.published_at ?? null,
      url: data.html_url ?? RELEASES_PAGE,
      assets: data.assets ?? []
    };
  } catch {
    return null;
  }
}

export function pickAsset(assets: ReleaseAsset[], platform: string): ReleaseAsset | undefined {
  if (platform === "mac" || platform === "macos" || platform === "darwin") {
    const dmgs = assets.filter((a) => a.name.endsWith(".dmg"));
    return dmgs.find((a) => a.name.includes("universal")) ?? dmgs[0];
  }
  if (platform === "win" || platform === "windows") {
    return assets.find((a) => a.name.endsWith("-setup.exe"));
  }
  return undefined;
}
