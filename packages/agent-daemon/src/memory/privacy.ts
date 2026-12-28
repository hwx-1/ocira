const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "私钥块", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
  { label: "OpenAI/Anthropic 风格 API Key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "GitHub Token", regex: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { label: "Slack Token", regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { label: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Bearer Token", regex: /\bBearer\s+[A-Za-z0-9._~+/-]{4,}/i },
  { label: "认证头", regex: /\b(?:(?:proxy-)?authorization|(?:set-)?cookie)["']?\s*[:=]\s*["']?[^\s"'{}]/iu },
  { label: "含认证信息的地址", regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*:[^\s/?#@]+@/iu },
  { label: "命令行凭证", regex: /(?:^|\s)(?:--(?:password|passwd|token|access-token|api-key|client-secret)[\s=]+["']?[^\s"']+|(?:-[uU]|--user)[\s=]+["']?[^\s"':]+:[^\s"']+)/u },
  { label: "凭证赋值", regex: /(?:\b(?:[\w-]+[_-])?(?:api[_ -]?key|pass(?:word|wd)|(?:access[_ -]?|refresh[_ -]?|auth[_ -]?)?token|(?:client[_ -]?)?secret|session[_ -]?id)\b|密码|密钥|令牌)["']?\s*(?:[:=]|是|为)\s*["']?[^\s"'{}]/iu }
];

/** 共享本机记忆、派生索引和 Bot 文件的过滤规则。只返回分类，不回显原文。 */
export function sensitiveMemoryReason(content: string): string | undefined {
  const normalized = content.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/gu, "");
  return SECRET_PATTERNS.find((pattern) => pattern.regex.test(normalized))?.label;
}

export function assertNoSecretInMemory(content: string): void {
  const reason = sensitiveMemoryReason(content);
  if (reason) throw new Error(`检测到疑似敏感凭证（${reason}），为保证安全禁止写入记忆`);
}
