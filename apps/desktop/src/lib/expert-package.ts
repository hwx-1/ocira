import { invoke, isTauri } from "@tauri-apps/api/core";
import { getLanguage } from "./i18n";

export const MAX_EXPERT_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_EXPERT_FILES = 100;
const MAX_EXPERT_SOURCE_BYTES = 512 * 1024;
const sizeOf = (value: string) => new TextEncoder().encode(value).length;
const problem = (zh: string, en: string) => new Error(getLanguage() === "zh" ? zh : en);

export type ExpertPackageFile = { fileName: string; content: string };
type LocalExpertFile = Pick<File, "name" | "size" | "text">;

function validateFiles(input: unknown[]): ExpertPackageFile[] {
  if (!input.length || input.length > MAX_EXPERT_FILES) {
    throw problem("请选择 1 至 100 个专家文件。", "Choose between 1 and 100 expert files.");
  }
  const checked: ExpertPackageFile[] = [];
  let total = 0;
  for (const entry of input) {
    const item = entry as Partial<ExpertPackageFile> | null;
    if (!item || typeof item.fileName !== "string" || !item.fileName.trim()
      || item.fileName.length > 255 || /[\x00-\x1f\x7f/\\]/u.test(item.fileName)
      || !/\.md$/iu.test(item.fileName) || typeof item.content !== "string" || !item.content.trim()) {
      throw problem("专家包包含无效的 Markdown 文件名或内容。", "The package contains an invalid Markdown name or file.");
    }
    const bytes = sizeOf(item.content);
    total += bytes;
    if (bytes > MAX_EXPERT_SOURCE_BYTES || total > MAX_EXPERT_PACKAGE_BYTES) {
      throw problem("专家包最多 8 MiB，单个 Markdown 最多 512 KiB。", "Expert packages are limited to 8 MiB, with 512 KiB per Markdown file.");
    }
    checked.push({ fileName: item.fileName, content: item.content });
  }
  return checked;
}

export async function readExpertPackage(selected: Iterable<LocalExpertFile>): Promise<ExpertPackageFile[]> {
  const files = Array.from(selected);
  if (!files.length || files.length > MAX_EXPERT_FILES) throw problem("请选择 1 至 100 个专家文件。", "Choose between 1 and 100 expert files.");
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_EXPERT_PACKAGE_BYTES) {
    throw problem("专家包最多 8 MiB。", "Expert packages are limited to 8 MiB.");
  }
  const entries: unknown[] = [];
  for (const file of files) {
    if (!/\.(?:json|md)$/iu.test(file.name)) throw problem("只支持 Markdown 或 Ocira 专家包 JSON。", "Choose Markdown files or an Ocira expert package.");
    if (/\.md$/iu.test(file.name) && file.size > MAX_EXPERT_SOURCE_BYTES) {
      throw problem("单个 Markdown 最多 512 KiB。", "Markdown files are limited to 512 KiB each.");
    }
    const text = await file.text();
    if (sizeOf(text) > MAX_EXPERT_PACKAGE_BYTES) throw problem("专家包最多 8 MiB。", "Expert packages are limited to 8 MiB.");
    if (/\.md$/iu.test(file.name)) entries.push({ fileName: file.name, content: text });
    else {
      let parsed: { format?: unknown; version?: unknown; files?: unknown };
      try { parsed = JSON.parse(text.replace(/^\uFEFF/u, "")); }
      catch { throw problem("无法读取专家包 JSON。", "The expert package is not valid JSON."); }
      if (!parsed || parsed.format !== "myagent-experts" || parsed.version !== 1 || !Array.isArray(parsed.files)) {
        throw problem("这不是受支持的 Ocira 专家包。", "This is not a supported Ocira expert package.");
      }
      if (parsed.files.length + entries.length > MAX_EXPERT_FILES) {
        throw problem("最多导入 100 个专家文件。", "Import up to 100 expert files.");
      }
      entries.push(...parsed.files);
    }
  }
  return validateFiles(entries);
}

export function serializeExpertPackage(input: ExpertPackageFile[], suggestedName?: string) {
  const files = validateFiles(input);
  if (files.length === 1) return { fileName: files[0].fileName, content: files[0].content, mime: "text/markdown" };
  // Compact encoding avoids exporting bundles larger than the import limit.
  const content = JSON.stringify({ format: "myagent-experts", version: 1, files });
  if (sizeOf(content) > MAX_EXPERT_PACKAGE_BYTES) throw problem("专家包超过 8 MiB，请分批导出。", "The package exceeds 8 MiB. Export in smaller batches.");
  const stem = suggestedName?.replace(/[^a-z0-9_-]/giu, "-").slice(0, 60) || "ocira-experts";
  return { fileName: `${stem}-${new Date().toISOString().slice(0, 10)}.json`, content, mime: "application/json" };
}

export async function saveExpertPackage(files: ExpertPackageFile[], suggestedName?: string): Promise<"saved" | "download" | "cancelled"> {
  const { fileName, content, mime } = serializeExpertPackage(files, suggestedName);
  const bytes = new TextEncoder().encode(content);
  if (isTauri()) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 16_384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
    const saved = await invoke<boolean>("save_attachment_download", { fileName, data: btoa(binary) });
    return saved ? "saved" : "cancelled";
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  try { link.click(); } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return "download";
}
