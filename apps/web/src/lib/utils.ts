import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * 自定义字号必须登记进 tailwind-merge：否则 `text-caption` 会被归为「文字颜色」，
 * 覆盖按钮 / 徽标变体自带的 text-primary-foreground 等颜色类（表现为黑底黑字）。
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["display", "display-sm", "title", "title-sm", "lead", "body", "caption"] }]
    }
  }
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
