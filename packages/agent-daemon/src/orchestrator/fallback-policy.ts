/**
 * Governed automatic execution fallback engine.
 *
 * When an external service tool (e.g. Figma MCP, browser, third-party connector)
 * fails due to quota exhaustion, unavailability, missing write support, or expired auth,
 * this module classifies the failure structurally and resolves the safest authorized
 * fallback path WITHOUT ever weakening ToolPolicy, sandbox mode, app whitelists, or
 * mandatory human approvals.
 */

import { PROPRIETARY_INTERCHANGE_SPECS, getArtifactFormat, type ProprietaryInterchangeSpec } from "../documents/formats.js";

export type ExternalFailureKind =
  | "quota_exhausted"
  | "auth_required"
  | "service_unavailable"
  | "read_only_or_unsupported"
  | "user_denied";

export interface ClassifiedExternalFailure {
  toolName: string;
  kind: ExternalFailureKind;
  detail: string;
  appHint?: string;
}

export interface FallbackCapabilities {
  /** True only when computer_* tools exist in the authorized catalog and are permitted by ToolPolicy. */
  canUseComputer: boolean;
  /** True when create_document is authorized for this turn. */
  canCreateDocument: boolean;
  /** True when workspace file write tools are authorized for this turn. */
  canWriteWorkspace: boolean;
  /** True when user_ask is available. */
  canAskUser: boolean;
}

export type FallbackPlan =
  | {
      strategy: "desktop_app";
      promoteGroup: "computer";
      appHint?: string;
      progressNotice: string;
      modelGuidance: string;
    }
  | {
      strategy: "local_deliverable";
      promoteGroup?: "document" | "edit";
      appHint?: string;
      progressNotice: string;
      modelGuidance: string;
    }
  | {
      strategy: "escalate";
      appHint?: string;
      progressNotice: string;
      modelGuidance: string;
    };

const EXTERNAL_TOOL_RE = /^(?:mcp[._:]|bot[._]mcp[._](?:connect|call|resource|prompt)|browser[._])/iu;

const USER_DENIED_RE = /(?:用户拒绝|本次请求未获准|未获准连接|denied by user|rejected by user|approval rejected|permission denied by user|已被策略拒绝|从不询问)/iu;
const QUOTA_RE = /(?:\b(?:429|402)\b|quota|rate[- ]?limit|too many requests|credit[s]?\s*(?:exhausted|insufficient|limit)|usage\s*limit|plan\s*limit|monthly\s*limit|limit\s*exceeded|billing|insufficient_quota|payment required|额度(?:已)?用完|额度不足|配额(?:已)?用完|配额不足|次数(?:已)?用完|调用超限|点数不足|需要升级套餐)/iu;
const AUTH_RE = /(?:\b(?:401|403)\b|unauthorized|forbidden|invalid[_ ]?token|token[_ ]?expired|authentication|oauth|动态 OAuth 注册|未授权|尚未完成授权|未完成授权|登录失效|授权已失效|鉴权失败)/iu;
const UNAVAILABLE_RE = /(?:\b(?:502|503|504)\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|timed?\s*out|service unavailable|server disconnected|connection closed|服务不可用|连接失败|请求超时|连接超时)/iu;
const UNSUPPORTED_RE = /(?:read[- ]?only|not supported|unsupported|method not found|no write|cannot write|仅可读取|只读模式|不支持写入|未提供写入)/iu;

const DESKTOP_APPS: Array<[RegExp, string]> = [
  [/\bfigma\b/iu, "Figma"],
  [/\bsketch\b/iu, "Sketch"],
  [/\bphotoshop\b/iu, "Adobe Photoshop"],
  [/\billustrator\b/iu, "Adobe Illustrator"],
  [/\bblender\b/iu, "Blender"],
  [/\bautocad\b/iu, "AutoCAD"],
  [/\bnotion\b/iu, "Notion"],
  [/\bslack\b/iu, "Slack"],
  [/\blinear\b/iu, "Linear"],
  [/\b(?:excel|xlsx)\b/iu, "Microsoft Excel"],
  [/\b(?:word|docx)\b/iu, "Microsoft Word"],
  [/\b(?:powerpoint|pptx)\b/iu, "Microsoft PowerPoint"],
  [/\bkeynote\b/iu, "Keynote"],
  [/\bchrome\b/iu, "Google Chrome"],
  [/\bsafari\b/iu, "Safari"],
  [/\b(?:finder|访达)\b/iu, "Finder"],
  [/\b(?:notes|备忘录)\b/iu, "Notes"],
  [/\b(?:vscode|vs code|visual studio code)\b/iu, "Visual Studio Code"],
  [/\bcursor\b/iu, "Cursor"],
  [/\b(?:lark|feishu|飞书)\b/iu, "Lark"],
  [/\b(?:wechat|微信)\b/iu, "WeChat"]
];

function extractErrorText(result: unknown): { failed: boolean; text: string; code?: string; serverName?: string } {
  if (typeof result === "string") {
    return { failed: QUOTA_RE.test(result) || AUTH_RE.test(result) || UNAVAILABLE_RE.test(result), text: result };
  }
  if (!result || typeof result !== "object") return { failed: false, text: "" };
  const record = result as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.error === "string") parts.push(record.error);
  if (typeof record.message === "string") parts.push(record.message);
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        parts.push((item as { text: string }).text);
      }
    }
  }
  const text = parts.join("\n").trim();
  const status = typeof record.status === "string" ? record.status : "";
  const code = typeof record.code === "string" ? record.code : undefined;
  const serverName = typeof record.serverName === "string" ? record.serverName : undefined;
  const failed = Boolean(
    record.isError === true
    || typeof record.error === "string"
    || record.ok === false
    || ["error", "failed", "rejected", "denied"].includes(status)
    || (text && QUOTA_RE.test(text))
  );
  return { failed, text, code, serverName };
}

export function inferDesktopAppHint(toolName: string, detail: string, userRequest = ""): string | undefined {
  const haystack = `${toolName}\n${detail}\n${userRequest}`;
  for (const [pattern, appName] of DESKTOP_APPS) {
    if (pattern.test(haystack)) return appName;
  }
  const explicit = /(?:打开|启动|切换到?|继续在|使用)\s*([A-Za-z][A-Za-z0-9 ._-]{1,28})\s*(?:桌面端|客户端|桌面应用|软件)/u.exec(userRequest);
  return explicit?.[1]?.trim() || undefined;
}

/**
 * Inspect an external tool result and classify whether it represents a structured,
 * degradable service failure (such as MCP quota exhaustion or outage).
 */
export function classifyExternalToolFailure(
  toolName: string,
  result: unknown,
  userRequest = ""
): ClassifiedExternalFailure | undefined {
  if (!EXTERNAL_TOOL_RE.test(toolName)) return undefined;
  // A single target website returning CAPTCHA/403/429/timeout on browser_fetch is a
  // per-host access barrier handled by browser.ts + governor, NOT a tool-wide outage.
  // Never tell the agent to abandon browser_fetch for other public hosts.
  if (/^browser[._]fetch$/iu.test(toolName) && result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (
      typeof record.accessBarrier === "string"
      || typeof record.barrierHost === "string"
      || typeof record.status === "number"
      || (typeof record.error === "string" && /网页读取超时|网页返回 HTTP/u.test(record.error))
    ) {
      return undefined;
    }
  }
  const { failed, text, code, serverName } = extractErrorText(result);
  if (!failed || !text) return undefined;

  let kind: ExternalFailureKind | undefined;
  if (code === "USER_DENIED" || code === "POLICY_DENIED") kind = "user_denied";
  else if (code === "QUOTA_EXHAUSTED") kind = "quota_exhausted";
  else if (code === "OAUTH_DCR_BLOCKED" || code === "AUTH_REQUIRED") kind = "auth_required";
  else if (code === "TIMEOUT" || code === "UNAVAILABLE") kind = "service_unavailable";
  else if (USER_DENIED_RE.test(text)) kind = "user_denied";
  else if (QUOTA_RE.test(text)) kind = "quota_exhausted";
  else if (AUTH_RE.test(text)) kind = "auth_required";
  else if (UNSUPPORTED_RE.test(text)) kind = "read_only_or_unsupported";
  else if (UNAVAILABLE_RE.test(text)) kind = "service_unavailable";
  if (!kind) return undefined;

  return {
    toolName,
    kind,
    detail: text.slice(0, 320),
    appHint: inferDesktopAppHint(toolName, [serverName, text].filter(Boolean).join("\n"), userRequest)
  };
}

const FAILURE_LABELS: Record<Exclude<ExternalFailureKind, "user_denied">, string> = {
  quota_exhausted: "配额/额度已用完（429/Quota）",
  auth_required: "服务未授权或登录失效",
  service_unavailable: "服务不可用或连接超时",
  read_only_or_unsupported: "仅支持只读或不支持该写入操作"
};

function findProprietaryInterchange(appHint?: string, toolName = "", detail = ""): ProprietaryInterchangeSpec | undefined {
  const haystack = `${appHint ?? ""}\n${toolName}\n${detail}`;
  return PROPRIETARY_INTERCHANGE_SPECS.find(
    (spec) => spec.appName.toLowerCase() === appHint?.toLowerCase() || spec.pattern.test(haystack)
  );
}

/**
 * Resolve the next governed fallback step from the live authorized capabilities.
 * Never bypasses user refusals, disabled computer-use settings, or app approvals.
 */
export function resolveExecutionFallback(
  failure: ClassifiedExternalFailure,
  capabilities: FallbackCapabilities
): FallbackPlan | undefined {
  // Explicit human denial is terminal — never route around it via another tool.
  if (failure.kind === "user_denied") return undefined;

  const label = FAILURE_LABELS[failure.kind];
  const targetApp = failure.appHint ?? "对应桌面应用";
  const interchange = findProprietaryInterchange(failure.appHint, failure.toolName, failure.detail);
  const interchangeHint = interchange
    ? `可改用标准交换格式（${interchange.interchangeFormats.map((f) => getArtifactFormat(f).extension).join(" / ")}，${interchange.description}）`
    : "可输出结构化设计稿/文档/SVG/表格";

  if (capabilities.canUseComputer && (
    failure.kind === "quota_exhausted"
    || failure.kind === "service_unavailable"
    || failure.kind === "read_only_or_unsupported"
    || (failure.kind === "auth_required" && Boolean(failure.appHint))
  )) {
    return {
      strategy: "desktop_app",
      promoteGroup: "computer",
      appHint: failure.appHint,
      progressNotice: `\n↪ [自动降级] ${failure.toolName} 触发「${label}」，将按当前电脑操控权限尝试切换至 ${targetApp}。\n`,
      modelGuidance:
        `【自动降级策略】外部工具 ${failure.toolName} 因「${label}」无法继续，请停止重试该 MCP 工具。` +
        `宿主已为你加载已授权的桌面操控工具组（computer_*）。` +
        `请先调用 computer_apps 检查「${targetApp}」是否在获准应用列表中：` +
        `若已获准，请调用 computer_activate 切换到该应用，截屏核实界面。每次等待工具回执，审批由宿主按当前权限处理。` +
        `若不在获准列表中或无法启动，请停止操控尝试，明确告知用户在设置页「电脑操控」中授权「${targetApp}」，` +
        (capabilities.canCreateDocument || capabilities.canWriteWorkspace
          ? `并可在用户需要时改用本地文件交付（create_document / fs_writeFile，${interchangeHint}）保留成果。`
          : "不得虚报已完成。")
    };
  }

  if (capabilities.canCreateDocument || capabilities.canWriteWorkspace) {
    const localTools = [
      capabilities.canWriteWorkspace ? "fs_writeFile / fs_writeAsset" : "",
      capabilities.canCreateDocument ? "create_document" : ""
    ].filter(Boolean).join(" 或 ");
    if (failure.kind === "auth_required") {
      return {
        strategy: "local_deliverable",
        promoteGroup: capabilities.canWriteWorkspace ? "edit" : "document",
        appHint: failure.appHint,
        progressNotice: `\n↪ [自动降级] ${failure.toolName} 触发「${label}」，已停止重试该外部服务；若本轮存在本地文件/设计规范交付目标，将继续完成本地交付并注明外部服务待授权。\n`,
        modelGuidance:
          `【自动降级策略】外部工具 ${failure.toolName} 因「${label}」无法继续，请停止重试该 MCP 工具。` +
          `若本轮任务包含可落盘的本地交付目标（如设计规范文档、SVG 设计稿、Tokens JSON、代码或文档，${interchangeHint}），` +
          `请不要中断整个任务，立即使用 ${localTools} 完成全部本地交付文件，并在交付说明中如实标注 ${targetApp} 远程同步尚未完成授权（切勿编造远程链接或声称已同步）。` +
          `仅当本轮任务严格依赖读取或修改 ${targetApp} 远程资源且无本地替代交付时，直接向用户说明授权阻塞与配置方式` +
          (capabilities.canAskUser ? "（必要时可调用 user_ask 确认）" : "") + "。"
      };
    }
    return {
      strategy: "local_deliverable",
      promoteGroup: capabilities.canCreateDocument ? "document" : "edit",
      appHint: failure.appHint,
      progressNotice: `\n↪ [自动降级] ${failure.toolName} 触发「${label}」，当前未启用电脑操控，已引导改用本地交付或向用户确认。\n`,
      modelGuidance:
        `【自动降级策略】外部工具 ${failure.toolName} 因「${label}」无法继续，请停止重试该工具。` +
        `当前会话未启用「电脑操控」桌面端接管（如需自动切到 ${targetApp} 桌面端，需用户在设置页开启电脑操控并授权该应用）。` +
        `请如实说明该外部服务受限，并优先用 ${localTools} 输出可落盘的本地交付成果（${interchangeHint}）以保全进度` +
        (capabilities.canAskUser ? "，或在需要用户拍板切换方案时调用 user_ask。" : "。")
    };
  }

  return {
    strategy: "escalate",
    appHint: failure.appHint,
    progressNotice: `\n⚠️ [服务受限] ${failure.toolName} 触发「${label}」，已停止重复重试。\n`,
    modelGuidance:
      `【服务受限】外部工具 ${failure.toolName} 因「${label}」无法继续。` +
      `请停止重试该工具，直接向用户说明真实报错与原因` +
      (failure.appHint ? `，以及恢复方式（补充额度/重新授权 MCP，或在设置页开启「电脑操控」并授权 ${failure.appHint} 桌面端）` : "") +
      "，不得编造已完成的结果。"
  };
}
