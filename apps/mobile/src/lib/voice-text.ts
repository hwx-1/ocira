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
