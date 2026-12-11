import { open } from "@tauri-apps/plugin-dialog";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * 打开系统文件夹选择器（引入文件夹）。
 * 浏览器预览下没有原生能力：返回 null，调用方退回「粘贴本机绝对路径」输入框。
 */
export async function pickFolder(title = "选择要引入的文件夹"): Promise<string | null> {
  if (!isTauri) return null;
  const picked = await open({ directory: true, multiple: false, title });
  return typeof picked === "string" ? picked : null;
}

/**
 * 打开系统文件夹选择器并允许多选（多根工作区）。
 * 浏览器预览下没有原生能力：返回 null，调用方退回「粘贴本机绝对路径」输入框。
 */
export async function pickFolders(title = "选择要引入的文件夹（可多选）"): Promise<string[] | null> {
  if (!isTauri) return null;
  const picked = await open({ directory: true, multiple: true, title });
  if (typeof picked === "string") return [picked];
  return Array.isArray(picked) ? picked.filter((p): p is string => typeof p === "string") : null;
}

/** 选择本地 .zip 插件包；浏览器预览返回 null，由调用方提供路径输入。 */
export async function pickPluginZip(title = "选择插件 zip 包"): Promise<string | null> {
  if (!isTauri) return null;
  const picked = await open({
    directory: false,
    multiple: false,
    title,
    filters: [{ name: "Plugin archive", extensions: ["zip"] }]
  });
  return typeof picked === "string" ? picked : null;
}

/** 是否可用原生选择器（用于决定 UI 文案与是否显示路径输入框） */
export const canPickFolder = isTauri;
