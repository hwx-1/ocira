import { randomUUID } from "node:crypto";
import type { CoreMessage } from "ai";
import { resolveImportedCodexPath } from "../local-agents.js";
import { isAntigravityCli, type LocalCliMessage } from "../local-cli-runner.js";
import type { ProviderEndpoint } from "./types.js";

/** 把上层消息压平为纯文本消息（本机 CLI headless 只支持文本对话） */
export function toLocalCliMessages(prompt?: string, messages?: CoreMessage[]): LocalCliMessage[] {
  const flatten = (content: CoreMessage["content"]): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part: any) => (typeof part === "string" ? part : part?.type === "text" ? part.text : ""))
        .join("");
    }
    return String(content ?? "");
  };
  if (messages && messages.length > 0) {
    return messages.map((m) => ({ role: m.role as LocalCliMessage["role"], content: flatten(m.content) }));
  }
  return [{ role: "user", content: prompt ?? "" }];
}

export function localCliParams(
  ep: ProviderEndpoint,
  params: {
    system: string;
    prompt?: string;
    messages?: CoreMessage[];
    abortSignal?: AbortSignal;
    cwd?: string;
    allowWrite?: boolean;
    ephemeral?: boolean;
    ociraSessionId?: string;
    getCliSessionId?: (sessionKey: string) => string | undefined;
    onCliSessionId?: (sessionKey: string, sessionId: string) => void;
  }
) {
  if (!ep.extraConfig?.cliKind || !ep.extraConfig?.cliPath) {
    throw new Error(`[LocalCLI] 通道 ${ep.endpointId} 缺少 cliKind / cliPath 配置，请重新扫描接入`);
  }
  const cliKind = ep.extraConfig.cliKind;
  const ephemeral = params.ephemeral ?? true;
  // agy 和桌面 agentapi 的会话互不相通，切换具体型号也不能沿用另一型号的会话。
  const sessionKey = cliKind === "antigravity" && isAntigravityCli(ep.extraConfig.cliPath)
    ? `agy:${ep.endpointId}` : cliKind;
  return {
    cliKind,
    cliPath: cliKind === "codex" && ep.extraConfig.localAppKind === "codex"
      ? resolveImportedCodexPath(ep.extraConfig.cliPath)
      : ep.extraConfig.cliPath,
    model: ep.actualModelName,
    system: params.system,
    messages: toLocalCliMessages(params.prompt, params.messages),
    abortSignal: params.abortSignal,
    cwd: params.cwd,
    allowWrite: params.allowWrite,
    ephemeral,
    // OpenClaw also treats a fallback --session-id as a resume. Never reuse
    // the public chat ID when the host rejected its cached policy fingerprint.
    ociraSessionId: ephemeral ? undefined : cliKind === "openclaw" && params.getCliSessionId ? randomUUID() : params.ociraSessionId,
    cliSessionId: ephemeral ? undefined : params.getCliSessionId?.(sessionKey),
    onSessionId: ephemeral ? undefined : (sid: string) => params.onCliSessionId?.(sessionKey, sid)
  };
}
