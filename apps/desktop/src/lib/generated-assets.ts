/**
 * 对话里「AI 生成素材」落盘清单的解析（对应 daemon 的 formatGeneratedAssetsNotice）：
 *
 *   **已生成素材（已写入项目目录，可在文件面板查看）**
 *   - `myagent-assets/logo.svg`（SVG 矢量素材，96 B）
 *
 * 消息正文里保留清单文本，是为了历史消息、群聊、移动端都能看到真实路径；
 * 桌面端把它解析出来渲染成可点击 / 可预览的卡片，并把清单文本从正文里去掉，避免重复。
 */

export type GeneratedAssetKind = "image" | "pdf" | "font" | "text" | "binary";

export interface GeneratedAssetView {
  /** 相对项目根目录的路径，如 myagent-assets/logo.svg */
  path: string;
  /** 文件名，如 logo.svg */
  name: string;
  /** 落盘清单里的描述，如「SVG 矢量素材，96 B」 */
  detail: string;
  kind: GeneratedAssetKind;
  /** 从描述里解析出的字节数（解析不出时缺省） */
  bytes?: number;
}

/** 清单标题（保持与 daemon 输出一致；允许括号内文案演进） */
const NOTICE_HEADING_RE = /^\*\*已生成素材（[^）]*）\*\*$/;
/** 清单条目：- `myagent-assets/logo.svg`（SVG 矢量素材，96 B） */
const NOTICE_ITEM_RE = /^[-*]\s+`([^`]+)`\s*（([^（）]*)）$/;
/** 描述里的体积：96 B / 1.2 KB / 2.05 MB */
const SIZE_RE = /([\d.]+)\s*(B|KB|MB)\b/i;

const IMAGE_EXT = new Set(["svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "avif"]);
const FONT_EXT = new Set(["ttf", "otf", "woff", "woff2"]);
const TEXT_EXT = new Set(["md", "txt", "csv", "json", "html"]);

function extensionOf(name: string): string {
  const clean = name.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  return dot > 0 ? clean.slice(dot + 1).toLowerCase() : "";
}

function kindOf(path: string, detail: string): GeneratedAssetKind {
  const ext = extensionOf(path);
  if (IMAGE_EXT.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (FONT_EXT.has(ext)) return "font";
  if (TEXT_EXT.has(ext)) return "text";
  if (/svg|矢量|图片|image/i.test(detail)) return "image";
  if (/pdf/i.test(detail)) return "pdf";
  if (/字体|font/i.test(detail)) return "font";
  if (/markdown|text|csv|json/i.test(detail)) return "text";
  return "binary";
}

function parseBytes(detail: string): number | undefined {
  const match = SIZE_RE.exec(detail);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const unit = match[2].toUpperCase();
  const scale = unit === "MB" ? 1024 * 1024 : unit === "KB" ? 1024 : 1;
  return Math.round(value * scale);
}

/** 素材种类的中文说明（卡片角标用） */
export function assetKindLabel(kind: GeneratedAssetKind): string {
  switch (kind) {
    case "image":
      return "图片";
    case "pdf":
      return "PDF";
    case "font":
      return "字体";
    case "text":
      return "文本";
    default:
      return "文件";
  }
}

/**
 * 把消息正文拆成「去掉素材清单后的正文」+「素材列表」。
 * 没有清单（或清单格式不完整）时原样返回正文，绝不吞掉用户内容。
 */
export function parseGeneratedAssets(text: string): { body: string; assets: GeneratedAssetView[] } {
  const raw = String(text ?? "");
  if (!raw.trim()) return { body: raw, assets: [] };
  const lines = raw.split(/\r?\n/);

  // 从后往前找标题：清单永远是回复末尾追加的
  let headingIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (NOTICE_HEADING_RE.test(lines[i].trim())) {
      headingIndex = i;
      break;
    }
  }
  if (headingIndex < 0) return { body: raw, assets: [] };

  const assets: GeneratedAssetView[] = [];
  let endIndex = headingIndex + 1;
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      if (assets.length > 0) break;
      endIndex = i + 1;
      continue;
    }
    const match = NOTICE_ITEM_RE.exec(line);
    if (!match) break;
    const assetPath = match[1].trim();
    const detail = match[2].trim();
    if (!assetPath) break;
    assets.push({
      path: assetPath,
      name: assetPath.split(/[\\/]/).pop() ?? assetPath,
      detail,
      kind: kindOf(assetPath, detail),
      bytes: parseBytes(detail)
    });
    endIndex = i + 1;
  }
  if (assets.length === 0) return { body: raw, assets: [] };

  const body = [...lines.slice(0, headingIndex), ...lines.slice(endIndex)]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { body, assets };
}

/**
 * 只取「去掉素材清单后的正文」。
 * 收起态速览、一行摘要这类只要一句话的地方用它，避免摘要里出现「已生成素材…」清单。
 */
export function stripGeneratedAssetsNotice(text: string): string {
  return parseGeneratedAssets(text).body;
}

/** 卡片需要提前拉取预览的最大体积（超过则等用户点击再读，避免消息流一次拉太多字节） */
export const AUTO_PREVIEW_MAX_BYTES = 3 * 1024 * 1024;
