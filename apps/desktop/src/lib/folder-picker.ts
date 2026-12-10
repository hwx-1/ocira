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

/** 是否可用原生选择器（用于决定 UI 文案与是否显示路径输入框） */
export const canPickFolder = isTauri;
