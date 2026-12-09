/**
 * 编辑器内「AI 改写」的纯逻辑：选区快照 → 派发任务用的提示词。
 * 与 Monaco 解耦，方便单测（组件里只负责取选区和调 RPC）。
 */

export interface EditorSelection {
  /** 选中文本；空选区不会到这里（组件侧已过滤） */
  text: string;
  startLine: number;
  endLine: number;
}

/** 编辑器里选过的模型单独记，避免覆盖任务输入框的选择 */
export const EDITOR_MODEL_STORAGE_KEY = "myagent.desktop.editorModel";

export interface EditPromptInput {
  /** 相对工作区根的文件路径：Agent 在项目目录里执行，相对路径更稳 */
  relPath: string;
  /** Monaco 语言 id，用于给选区代码块加高亮 */
  language: string;
  /** 用户自然语言指令 */
  instruction: string;
  /** 打开浮层时的选区快照（之后继续编辑不影响本次上下文） */
  selection: EditorSelection | null;
}

/** 把「改哪个文件 + 改什么 + 参考代码」拼成一条完整的任务描述 */
export function buildEditPrompt(input: EditPromptInput): string {
  const lines = [
    `请在当前项目里直接修改文件：${input.relPath}`,
    "",
    "修改要求：",
    input.instruction.trim()
  ];

  if (input.selection) {
    const { startLine, endLine, text } = input.selection;
    lines.push(
      "",
      `下面是当前选中的第 ${startLine}-${endLine} 行，作为改动范围的参考：`,
      "",
      `\`\`\`${input.language}`,
      text,
      "```"
    );
  }

  lines.push(
    "",
    "执行约束：",
    "1. 直接编辑上面这个文件，不要新建副本或临时文件；",
    "2. 只做满足要求所必需的改动，不要顺带重构无关代码；",
    "3. 保持文件原有风格（缩进、命名、注释语言）；",
    "4. 完成后用一句话说明改了哪里。"
  );

  return lines.join("\n");
}
