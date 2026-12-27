/** 拼接已有草稿与新识别的语音片段：中英文边界智能补空格 */
export function joinTranscript(base: string, addition: string): string {
  const left = base.trimEnd();
  const right = addition.trim();
  if (!left) return right;
  if (!right) return left;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  const needsSpace = /[A-Za-z0-9]$/.test(lastChar) && /^[A-Za-z0-9]/.test(firstChar);
  return needsSpace ? `${left} ${right}` : `${left}${right}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface AttachedFileSnippet {
  name: string;
  size: number;
  mimeType: string;
  textContent?: string;
}

/** 将附加的文件内容拼接进发送给模型的消息正文 */
export function composeMessageWithFiles(text: string, files: AttachedFileSnippet[]): string {
  const trimmed = text.trim();
  if (files.length === 0) return trimmed;
  const blocks = files.map((file) => {
    const header = `[附件文件: ${file.name} (${formatFileSize(file.size)})]`;
    if (file.textContent && file.textContent.trim().length > 0) {
      return `${header}\n\`\`\`\n${file.textContent}\n\`\`\``;
    }
    return `${header}（非纯文本文件，类型: ${file.mimeType}）`;
  });
  return trimmed ? `${trimmed}\n\n${blocks.join("\n\n")}` : `请查看以下附件文件：\n\n${blocks.join("\n\n")}`;
}
