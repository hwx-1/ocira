/**
 * 长文本「默认收起、只展示 N 行」的纯逻辑。
 *
 * 背景：节点详情抽屉里的「认领任务说明」常常一次给出十几行任务简报，
 * 默认整段铺开会把抽屉里的其它信息（依赖、步骤、输出）全挤到下面，
 * 因此默认只留最后 N 行，用户点「展开全部」后再看完整内容。
 */

/** 收起状态下默认展示的行数 */
export const COLLAPSE_LINE_LIMIT = 5;

export interface CollapsedText {
  /** 当前应该渲染出来的文本（收起时开头带省略号） */
  text: string;
  /** 原文是否超过限制行数（决定是否需要展示展开/收起按钮） */
  truncatable: boolean;
  /** 原文总行数（用于按钮文案「展开全部（N 行）」） */
  totalLines: number;
  /** 收起时被隐藏掉的行数，展开 / 无需折叠时为 0 */
  hiddenLines: number;
}

/**
 * 按行折叠长文本。
 *
 * - `expanded = true` 或原文未超过 `maxLines` → 原样返回（仅规整换行符与尾部空行）
 * - `expanded = false` 且超过 `maxLines` → 取**最新的** `maxLines` 行，前置省略号
 *
 * 说明：这里的「最新」对静态说明文本等价于原文末尾，实现对流式追加的文本同样适用。
 */
export function collapseTextLines(
  text: string,
  options: { maxLines?: number; expanded?: boolean } = {}
): CollapsedText {
  const maxLines = Math.max(1, options.maxLines ?? COLLAPSE_LINE_LIMIT);
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  const totalLines = lines.length;
  const truncatable = totalLines > maxLines;

  if (!truncatable || options.expanded) {
    return { text: normalized, truncatable, totalLines, hiddenLines: 0 };
  }

  const hiddenLines = totalLines - maxLines;
  return {
    text: `…\n${lines.slice(hiddenLines).join("\n")}`,
    truncatable,
    totalLines,
    hiddenLines
  };
}
