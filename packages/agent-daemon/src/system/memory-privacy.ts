const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "私钥块", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "OpenAI/Anthropic 风格 API Key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "GitHub Token", regex: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { label: "Slack Token", regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { label: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Bearer Token", regex: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i },
  { label: "凭证赋值", regex: /(?:\b(?:api[_ -]?key|password|access[_ -]?token|client[_ -]?secret)\b|密码|密钥|令牌)\s*[:：=]\s*["']?[\w.\-+/]{8,}/iu }
];

/** 防止敏感凭证被写入 Bot 持久化记忆文件（MEMORY.md / memory/*.md）。 */
export function sensitiveMemoryReason(content: string): string | undefined {
  return SECRET_PATTERNS.find((pattern) => pattern.regex.test(content.normalize("NFKC")))?.label;
}

export function assertNoSecretInMemory(content: string): void {
  const reason = sensitiveMemoryReason(content);
  if (reason) throw new Error(`检测到疑似敏感凭证（${reason}），为保证安全禁止写入记忆`);
}
