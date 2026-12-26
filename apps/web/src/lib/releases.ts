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

export type MacArch = "arm64" | "x64" | "universal";

const MAC_ARCH_TOKENS: Record<Exclude<MacArch, "universal">, readonly string[]> = {
  arm64: ["aarch64", "arm64"],
  x64: ["x64", "x86_64", "intel"]
};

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

/** 下载链接里的芯片参数归一化；无法识别时返回 undefined（沿用通用包 / 旧行为） */
export function normalizeMacArch(value: string | null | undefined): MacArch | undefined {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  if (["arm64", "aarch64", "apple-silicon", "apple_silicon"].includes(normalized)) return "arm64";
  if (["x64", "x86_64", "intel"].includes(normalized)) return "x64";
  if (normalized === "universal") return "universal";
  return undefined;
}

/**
 * macOS 安装包选择：指定芯片时优先对应架构的 .dmg，缺失时回退到 universal；
 * 未指定芯片时只接受 universal（避免把某一个架构的包发给了另一种芯片的机器）。
 */
export function pickMacAsset(assets: ReleaseAsset[], arch?: MacArch): ReleaseAsset | undefined {
  const dmgs = assets.filter((asset) => asset.name.endsWith(".dmg"));
  const universal = dmgs.find((asset) => asset.name.includes("universal"));
  if (!arch || arch === "universal") return universal;
  const tokens = MAC_ARCH_TOKENS[arch];
  return dmgs.find((asset) => {
    const name = asset.name.toLowerCase();
    return tokens.some((token) => name.includes(token));
  }) ?? universal;
}

export function pickAsset(
  assets: ReleaseAsset[],
  platform: string,
  arch?: string | null
): ReleaseAsset | undefined {
  if (platform === "mac" || platform === "macos" || platform === "darwin") {
    return pickMacAsset(assets, normalizeMacArch(arch));
  }
  if (platform === "win" || platform === "windows") {
    // Existing Windows links omit arch. Never serve an x86 or ARM installer as x64.
    if (arch && !/^(x64|x86_64|amd64)$/i.test(arch)) return undefined;
    return assets.find((a) => /(?:^|[-_])(x64|x86_64|amd64)-setup\.exe$/i.test(a.name));
  }
  return undefined;
}
