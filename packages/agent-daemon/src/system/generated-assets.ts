import fs from "node:fs";
import path from "node:path";

/**
 * AI 生成素材「落盘」：
 * 对话（普通对话 / Bot 对话）与群聊讨论是纯文本流，模型没有文件工具，
 * 于是经常只回一句「已生成 logo.svg」而磁盘上什么都没有。
 * 这里把回复里内联的素材内容（SVG 代码块、base64 / data URL 等）确定性提取出来，
 * 写进项目目录 myagent-assets/，并在消息里附上真实的项目相对路径，保证「说的」就是「有的」。
 */

/** 生成素材落盘目录（相对项目根目录，可见、可直接在文件面板打开） */
export const GENERATED_ASSET_DIR = "myagent-assets";

/** 单条消息最多落盘的素材数量与单个素材体积上限 */
const MAX_ASSETS_PER_MESSAGE = 8;
/** 单个素材体积上限（fs.writeAsset 与对话自动落盘共用同一阈值） */
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;

export interface ExtractedGeneratedAsset {
  /** 建议文件名（含扩展名） */
  name: string;
  mimeType: string;
  /** 文本类素材（SVG / HTML 等）内容 */
  text?: string;
  /** 二进制素材的 base64 内容 */
  base64?: string;
  /** 原始 payload（data URL 场景用于把正文里巨型 base64 换成落盘路径） */
  source?: string;
}

export interface PersistedGeneratedAsset {
  /** 相对项目根目录的路径，如 myagent-assets/logo.svg */
  path: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: "image" | "pdf" | "font" | "text" | "binary";
  /** 原始 payload（仅内部用于替换正文） */
  source?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",
  pdf: "application/pdf",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  html: "text/html"
};

const EXT_BY_MIME: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "font/woff": "woff",
  "font/woff2": "woff2",
  "text/markdown": "md",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/json": "json",
  "text/html": "html"
};

/** 可作为素材落盘的扩展名（用于从代码块信息串与注释里识别文件名） */
const ASSET_EXT_PATTERN = Object.keys(MIME_BY_EXT).sort((a, b) => b.length - a.length).join("|");
const NAME_HINT_RE = new RegExp(
  `([A-Za-z0-9\\u4e00-\\u9fa5][A-Za-z0-9\\u4e00-\\u9fa5._-]*\\.(?:${ASSET_EXT_PATTERN}))`,
  "i"
);

/** 代码块语言 → 素材 MIME（按 base64 内容解析的语言） */
const BASE64_LANG_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  base64: ""
};

function normalizeMime(raw: string | undefined, name: string): string {
  const cleaned = String(raw ?? "").split(";")[0].trim().toLowerCase();
  if (cleaned) return cleaned;
  const ext = path.extname(name).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isTextMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "image/svg+xml" ||
    mime === "application/json" ||
    mime === "application/xml"
  );
}

function extensionOfMime(mime: string): string {
  return EXT_BY_MIME[mime.toLowerCase()] ?? "bin";
}

/** 二进制魔数嗅探：用于校验/纠正模型声明的 MIME，避免把 HTML 错误信息当图片落盘 */
function sniffMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("latin1") === "RIFF" &&
    buffer.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) {
    return "image/x-icon";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "wOFF") return "font/woff";
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "wOF2") return "font/woff2";
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("latin1") === "OTTO") return "font/otf";
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x01 && buffer[2] === 0x00 && buffer[3] === 0x00) {
    return "font/ttf";
  }
  const head = buffer.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return undefined;
}

/**
 * base64 内容的最终 MIME：以魔数为准（模型声明的 MIME 经常不准）；
 * 嗅探不出且声明的是二进制类型时直接拒绝，避免把错误文本 / 半截内容落成 .png 这种假素材。
 */
function resolveBinaryMime(declared: string, buffer: Buffer): string | undefined {
  const sniffed = sniffMime(buffer);
  if (sniffed) return sniffed;
  const normalized = normalizeMime(declared, "");
  return isTextMime(normalized) || normalized === "application/json" ? normalized : undefined;
}

/** 素材最终 MIME：内容魔数嗅探优先，其次声明的 MIME，最后按扩展名推断 */
export function resolveAssetMime(buffer: Buffer, declared: string | undefined, name: string): string {
  return sniffMime(buffer) ?? normalizeMime(declared, name);
}

/** 只接受确实是素材的 MIME：普通代码/文本块不会被当成素材落盘 */
function isAssetMime(mime: string): boolean {
  const value = mime.toLowerCase();
  return (
    value.startsWith("image/") ||
    value.startsWith("font/") ||
    value === "application/pdf" ||
    value === "application/json" ||
    value === "text/markdown" ||
    value === "text/csv"
  );
}

function decodeBase64(raw: string): Buffer | undefined {
  const compact = raw.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) return undefined;
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const buffer = Buffer.from(normalized, "base64");
    return buffer.length > 0 ? buffer : undefined;
  } catch {
    return undefined;
  }
}

function looksLikeSvg(text: string): boolean {
  return /<svg[\s>]/i.test(text);
}

function nameHintIn(text: string): string | undefined {
  const match = NAME_HINT_RE.exec(text);
  return match ? match[1] : undefined;
}

/** markdown 图片 / 链接的描述文字：`![hero](data:...)` → hero（后续再补扩展名） */
function altTextHint(context: string): string | undefined {
  const match = /!?\[([^\]]{1,80})\]\s*\(\s*$/.exec(context);
  if (!match) return undefined;
  const cleaned = match[1]
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, "")
    .replace(/^\.+/, "");
  return cleaned || undefined;
}

/** 代码块首行注释里的文件名（`<!-- logo.svg -->` / `// logo.svg` / `# logo.svg`） */
function leadingCommentHint(body: string): string | undefined {
  const head = body.split(/\r?\n/).slice(0, 4).join("\n");
  return nameHintIn(head.replace(/<svg[^>]*>/i, ""));
}

function assetKind(mime: string): PersistedGeneratedAsset["kind"] {
  const value = mime.toLowerCase();
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("font/")) return "font";
  if (value === "application/pdf") return "pdf";
  if (value.startsWith("text/")) return "text";
  return "binary";
}

function describeKind(asset: PersistedGeneratedAsset): string {
  const mime = asset.mimeType.toLowerCase();
  if (mime === "image/svg+xml") return "SVG 矢量素材";
  if (mime.startsWith("image/")) return "图片";
  if (mime === "application/pdf") return "PDF";
  if (mime.startsWith("font/")) return "字体";
  if (mime === "text/markdown") return "Markdown 文档";
  return mime || "素材";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 从模型回复里提取内联素材：
 * 1) ```` ```myagent-asset {"name":"logo.svg","mimeType":"image/svg+xml"} ```` 显式协议块；
 * 2) ```` ```svg ````（或含 `<svg>` 的 xml/html 块）；
 * 3) ```` ```png/base64/pdf ... ````（base64 内容）；
 * 4) 正文内联 `data:image/png;base64,...` / `data:application/pdf;base64,...`。
 */
export function extractGeneratedAssets(input: string): ExtractedGeneratedAsset[] {
  const text = String(input ?? "");
  if (!text.trim()) return [];
  const assets: ExtractedGeneratedAsset[] = [];
  const seen = new Set<string>();
  const push = (asset: ExtractedGeneratedAsset | undefined) => {
    if (!asset || assets.length >= MAX_ASSETS_PER_MESSAGE) return;
    const fingerprint = `${asset.mimeType}:${asset.text ?? asset.base64 ?? ""}`;
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    assets.push(asset);
  };

  // 内联 data URL（模型「直接画一张图」最常见的形态）
  const dataUrlRe = /data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g;
  for (const match of text.matchAll(dataUrlRe)) {
    const declared = match[1].toLowerCase();
    if (!isAssetMime(declared) && declared !== "application/octet-stream") continue;
    const base64 = match[2];
    const buffer = decodeBase64(base64);
    if (!buffer) continue;
    const mimeType = resolveBinaryMime(declared, buffer);
    if (!mimeType || !isAssetMime(mimeType)) continue;
    // 前置 200 字符可能是 `![alt](...)`：优先用 alt/描述里的文件名
    const context = text.slice(Math.max(0, (match.index ?? 0) - 200), match.index ?? 0);
    const hint = nameHintIn(context) ?? altTextHint(context);
    push({ name: hint ?? "", mimeType, base64, source: match[0] });
  }

  // 围栏代码块
  const fenceRe = /^[ \t]*```([^\r\n`]*)[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;
  for (const match of text.matchAll(fenceRe)) {
    const info = (match[1] ?? "").trim();
    const body = match[2] ?? "";
    if (!body.trim()) continue;
    const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();

    if (/^myagent-asset\b/i.test(info)) {
      const payload = info.replace(/^myagent-asset\b/i, "").trim();
      let meta: Record<string, unknown> = {};
      try {
        const parsed: unknown = payload ? JSON.parse(payload) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
      } catch {
        meta = {};
      }
      const hintedName = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : nameHintIn(info) ?? "";
      const mimeType = normalizeMime(
        typeof meta.mimeType === "string" ? meta.mimeType : typeof meta.mime === "string" ? meta.mime : undefined,
        hintedName
      );
      const declaredBase64 = meta.encoding === "base64" || !isTextMime(mimeType);
      if (declaredBase64) {
        const base64 = body.replace(/\s+/g, "");
        const buffer = decodeBase64(base64);
        if (!buffer) continue;
        const finalMime = resolveBinaryMime(mimeType, buffer);
        if (!finalMime || !isAssetMime(finalMime)) continue;
        push({ name: hintedName, mimeType: finalMime, base64, source: match[0] });
      } else {
        if (mimeType === "image/svg+xml" && !looksLikeSvg(body)) continue;
        // 文本素材保留源码在正文里，只落盘不删内容
        push({ name: hintedName, mimeType, text: body });
      }
      continue;
    }

    const svgLang = lang === "svg" || lang === "svg+xml";
    if (svgLang || (looksLikeSvg(body) && (lang === "" || lang === "xml" || lang === "html"))) {
      const name = nameHintIn(info) ?? leadingCommentHint(body) ?? "";
      push({ name, mimeType: "image/svg+xml", text: body });
      continue;
    }

    const base64Mime = BASE64_LANG_MIME[lang];
    if (base64Mime !== undefined) {
      const name = nameHintIn(info) ?? leadingCommentHint(body) ?? "";
      const base64 = body.replace(/\s+/g, "");
      const buffer = decodeBase64(base64);
      if (!buffer) continue;
      const mimeType = resolveBinaryMime(base64Mime || normalizeMime(undefined, name), buffer);
      if (!mimeType || !isAssetMime(mimeType)) continue;
      push({ name, mimeType, base64, source: match[0] });
    }
  }

  return assets.map((asset, index) => {
    const mime = normalizeMime(asset.mimeType, asset.name);
    const fallback = `asset-${index + 1}.${extensionOfMime(mime)}`;
    return { ...asset, mimeType: mime, name: asset.name?.trim() ? asset.name.trim() : fallback };
  });
}

/** 文件名安全化：去掉目录穿越与非法字符，并保证扩展名与 MIME 一致 */
function sanitizeAssetName(raw: string, mimeType: string): string {
  let base = path.basename(String(raw ?? "").replace(/\\/g, "/")).trim();
  base = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, "")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 80);
  if (!base) base = `asset.${extensionOfMime(mimeType)}`;
  const ext = path.extname(base).slice(1).toLowerCase();
  if (!ext) base = `${base}.${extensionOfMime(mimeType)}`;
  return base;
}

function safeDirName(raw: string | undefined): string {
  const value = String(raw ?? "").trim();
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== ".." ? value : GENERATED_ASSET_DIR;
}

function assetToBuffer(asset: ExtractedGeneratedAsset): Buffer | undefined {
  if (typeof asset.text === "string") return Buffer.from(asset.text, "utf8");
  if (typeof asset.base64 === "string") return decodeBase64(asset.base64);
  return undefined;
}

/**
 * 让落盘目录不被误提交：项目是 git 仓库、根目录已有 .gitignore 时追加一行 `myagent-assets/`。
 * 不新建 .gitignore（避免在用户目录里凭空造文件），也不改动已有条目。
 */
export function ensureAssetDirIgnored(projectPath: string, dirName: string = GENERATED_ASSET_DIR): boolean {
  const root = String(projectPath ?? "").trim();
  if (!root || !/^[A-Za-z0-9._-]+$/.test(dirName) || dirName === "." || dirName === "..") return false;
  const ignoreFile = path.join(root, ".gitignore");
  try {
    if (!fs.existsSync(path.join(root, ".git"))) return false;
    if (!fs.existsSync(ignoreFile)) return false;
    const current = fs.readFileSync(ignoreFile, "utf8");
    const entry = `${dirName}/`;
    const patterns = new Set([entry, dirName, `/${entry}`, `/${dirName}`]);
    const already = current
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => patterns.has(line));
    if (already) return false;
    const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    fs.writeFileSync(
      ignoreFile,
      `${current}${prefix}\n# AI 对话生成的素材（自动落盘目录，不入库）\n${entry}\n`,
      "utf8"
    );
    return true;
  } catch {
    return false;
  }
}

/** 把提取出的素材真实写入项目目录（同内容复用、异内容自动改名，避免覆盖用户文件） */
export function persistGeneratedAssets(options: {
  projectPath?: string | null;
  assets: ExtractedGeneratedAsset[];
  dirName?: string;
}): PersistedGeneratedAsset[] {
  const root = String(options.projectPath ?? "").trim();
  if (!root || options.assets.length === 0) return [];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const dirName = safeDirName(options.dirName);
  const absDir = path.join(root, dirName);
  try {
    fs.mkdirSync(absDir, { recursive: true });
  } catch {
    return [];
  }

  const persisted: PersistedGeneratedAsset[] = [];
  for (const asset of options.assets) {
    if (persisted.length >= MAX_ASSETS_PER_MESSAGE) break;
    const buffer = assetToBuffer(asset);
    if (!buffer || buffer.length === 0 || buffer.length > MAX_ASSET_BYTES) continue;
    const mimeType = sniffMime(buffer) ?? normalizeMime(asset.mimeType, asset.name);
    const baseName = sanitizeAssetName(asset.name, mimeType);
    const stem = path.basename(baseName, path.extname(baseName));
    const ext = path.extname(baseName);

    let finalName = baseName;
    let absPath = path.join(absDir, finalName);
    let reused = false;
    for (let attempt = 2; attempt <= 50; attempt += 1) {
      if (!fs.existsSync(absPath)) break;
      let existing: Buffer | undefined;
      try {
        existing = fs.readFileSync(absPath);
      } catch {
        existing = undefined;
      }
      if (existing && existing.equals(buffer)) {
        reused = true;
        break;
      }
      finalName = `${stem}-${attempt}${ext}`;
      absPath = path.join(absDir, finalName);
    }

    if (!reused) {
      try {
        fs.writeFileSync(absPath, buffer);
      } catch {
        continue;
      }
    }
    persisted.push({
      path: `${dirName}/${finalName}`,
      name: finalName,
      mimeType,
      bytes: buffer.length,
      kind: assetKind(mimeType),
      ...(asset.source ? { source: asset.source } : {})
    });
  }
  // 素材真的落盘了才顺手把目录加进项目 .gitignore，避免污染用户的 git 变更
  if (persisted.length > 0) ensureAssetDirIgnored(root, dirName);
  return persisted;
}

/** 落盘清单：直接附在消息末尾，用户一眼能看到真实文件路径 */
export function formatGeneratedAssetsNotice(assets: PersistedGeneratedAsset[]): string {
  if (assets.length === 0) return "";
  const lines = assets.map(
    (asset) => `- \`${asset.path}\`（${describeKind(asset)}，${formatBytes(asset.bytes)}）`
  );
  return ["**已生成素材（已写入项目目录，可在文件面板查看）**", ...lines].join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 对话 / 群聊回复的统一入口：提取素材 → 写进项目 → 正文里的巨型 payload 换成落盘路径 → 追加落盘清单。
 * 没绑定项目或没有素材时原样返回，不改变消息内容。
 */
export function ingestGeneratedAssets(options: {
  text: string;
  projectPath?: string | null;
  dirName?: string;
}): { text: string; assets: PersistedGeneratedAsset[]; dropped: number } {
  const raw = String(options.text ?? "");
  const extracted = extractGeneratedAssets(raw);
  if (extracted.length === 0) return { text: raw, assets: [], dropped: 0 };
  const persisted = persistGeneratedAssets({
    projectPath: options.projectPath,
    assets: extracted,
    dirName: options.dirName
  });
  if (persisted.length === 0) return { text: raw, assets: [], dropped: extracted.length };

  let text = raw;
  for (const asset of persisted) {
    if (!asset.source) continue;
    const sourceRe = new RegExp(escapeRegExp(asset.source), "g");
    // 正文里是 markdown 图片语法时整体替换，避免留下坏掉的 `![alt](路径)` 片段
    const imageRe = new RegExp(`!\\[[^\\]]*\\]\\(\\s*${escapeRegExp(asset.source)}\\s*\\)`, "g");
    if (imageRe.test(text)) {
      text = text.replace(imageRe, `（素材已写入 \`${asset.path}\`）`);
    } else {
      text = text.replace(sourceRe, `\`${asset.path}\``);
    }
  }
  return {
    text: `${text.trimEnd()}\n\n${formatGeneratedAssetsNotice(persisted)}`,
    assets: persisted,
    dropped: extracted.length - persisted.length
  };
}
