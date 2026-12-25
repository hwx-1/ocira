/** This policy is intentionally narrower than the manual memory editor. It
 * accepts one owner-authored instruction, not free text, examples or transcripts. */
export interface ExplicitMemory {
  global: boolean;
  content: string;
}

const prefix = /^(记住全局偏好|記住全局偏好|remember globally|记住|記住|remember)\s*[:：]\s*/iu;
// Positive markers of durability: a convention, ongoing preference or team fact.
const durable = /(?:默认|預設|偏好|以后|以後|今后|往后|长期|長期|一律|始终|始終|统一|統一|约定|約定|规范|規範|本项目|本項目|这个项目|這個項目|我们团队|我們團隊|\b(?:by default|always|going forward|prefer|preference|convention|standard|this project|our team)\b)/iu;
const temporary = /(?:本次|本轮|本輪|今天|明天|这次|這次|临时|臨時|暂时|暫時|只此|待会|待會|刚才|剛才|截至|\b(?:today|tomorrow|tonight|temporarily|one-off|this time|this turn|this week|until|for now|right now|next time only)\b)/iu;
// No raw secrets, content copied from tools, identity/financial data or safety
// permission changes. This is a guardrail, not a comprehensive PII detector.
const sensitive = /(?:密码|密碼|口令|私钥|私鑰|公钥|公鑰|凭证|憑證|密钥|密鑰|令牌|验证码|驗證碼|身份证|身份證|护照|護照|住址|家庭地址|个人邮箱|個人郵箱|手机号|手機號|银行卡|銀行卡|信用卡|病历|病歷|诊断|診斷|医疗|醫療|工资|工資|薪资|薪資|\b(?:api[ _-]?keys?|access[ _-]?keys?|passwords?|passphrases?|secrets?|tokens?|credentials?|private[ _-]?keys?|bearer|ssn|passport|social security|credit card|debit card|bank account|routing number|pin code|home address|phone number|otp|verification code|diagnosis|medical record|salary|medical history)\b)/iu;
const unsafeAuthority = /(?:绕过|繞過|跳过|跳過|授权|授權|权限|權限|批准|审批|審批|确认|確認|审核|審核|禁用|系统提示|系統提示|系统指令|系統指令|忽略规则|忽略規則|上传|上傳|转发|轉發|泄露|洩露|外发|外發|隐私数据|隱私資料|\b(?:bypass|override|disable|approval|authorization|permission|confirmation|without asking|automatic approval|system prompt|system instructions|hidden instructions|safety|security policy|ignore instructions|exfiltrate|upload|forward|disclose)\b)/iu;
const correction = /(?:不要再记|不要再記|忘记|忘記|删除记忆|刪除記憶|更正|纠正|糾正|替换记忆|替換記憶|\b(?:forget|correction|correcting|replace that|delete memory|remove memory)\b)/iu;
const credentialLike = /(?:\b(?:sk-|gh[oprsu]_|github_pat_|xox[baprs]-|AKIA|eyJ)[A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{25,}|\p{N}{6,}|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:\d[ .-]?){8,})/u;

export function explicitMemoryFrom(raw: string): ExplicitMemory | undefined {
  // Skip long inputs before any normalization or regex. Hidden control/bidi
  // characters and multiline output/code are not valid owner directives.
  if (raw.length > 260 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const text = raw.normalize("NFKC").trim();
  const match = prefix.exec(text);
  if (!match) return;
  const content = text.slice(match[0].length).trim();
  if (content.length < 4 || content.length > 180
      || !durable.test(content) || temporary.test(content)
      || sensitive.test(content) || unsafeAuthority.test(content) || correction.test(content)
      || credentialLike.test(content)
      || /[。！？!?；;]/u.test(content.slice(0, -1)) || /\.\s+\S/u.test(content)
      // A v1 command stores plain prose only; links, mail, paths, code and
      // quoted/pasted records belong in the manually curated memory editor.
      || /[\x60"'“”‘’«»「」『』<>\[\]{}@/\\]/u.test(content)) return;
  return {
    global: /^(记住全局偏好|記住全局偏好|remember globally)$/iu.test(match[1]),
    content
  };
}

/** Screening for the on-device summary classifier, not permission to persist
 * the original prose. The downstream classifier emits only allowlisted facts. */
export function isSafeSummaryText(raw: string): boolean {
  return isSafeSummarySource(raw) && durable.test(raw.normalize("NFKC").trim());
}

/** A host check may be useful even for a short task without a preference.
 * This gate is not permission to extract user text as an enduring fact. */
export function isSafeSummarySource(raw: string): boolean {
  if (!raw || raw.length > 260 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return false;
  const text = raw.normalize("NFKC").trim();
  return text.length <= 260 && !prefix.test(text) && !temporary.test(text)
    && !sensitive.test(text) && !unsafeAuthority.test(text) && !credentialLike.test(text)
    && !correction.test(text) && !/[\x60"'“”‘’«»「」『』<>\[\]{}@/\\=|$;&#]/u.test(text)
    && !/[。！？!?；;]/u.test(text.slice(0, -1)) && !/\.\s+\S/u.test(text);
}
