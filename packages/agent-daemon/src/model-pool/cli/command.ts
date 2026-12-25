import path from "node:path";
import type { LocalCliRunParams, CliOutputMode } from "./contracts.js";

export function buildPrompt(params: LocalCliRunParams): { prompt: string; systemText: string } {
  const nonSystem = params.messages.filter((m) => m.role !== "system");
  const systemParts = [
    params.system,
    ...params.messages.filter((m) => m.role === "system").map((m) => m.content)
  ].filter(Boolean);

  let prompt: string;
  const lastUser = [...nonSystem].reverse().find((m) => m.role === "user");
  if (!params.ephemeral && params.cliSessionId && lastUser) {
    // 续聊已知的客户端会话时只传最新一条用户消息，由客户端自身携带历史上下文
    prompt = lastUser.content;
  } else if (nonSystem.length === 1 && nonSystem[0].role === "user") {
    prompt = nonSystem[0].content;
  } else {
    prompt =
      "以下是此前对话记录，请以助手身份直接回复最后一条用户消息，不要复述记录：\n\n" +
      nonSystem.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`).join("\n\n");
  }
  return { prompt, systemText: systemParts.join("\n\n") };
}

export function isAntigravityCli(cliPath: string): boolean {
  return /^agy(?:\.(?:exe|cmd|bat|ps1))?$/i.test(path.basename(cliPath));
}

export function buildLocalCliCommand(params: LocalCliRunParams): { args: string[]; mode: CliOutputMode; stdin?: string } {
  const { prompt, systemText } = buildPrompt(params);
  const model = params.model?.trim();
  const useModel = model && model !== "default" && model !== "auto";
  const resumeId = !params.ephemeral ? params.cliSessionId?.trim() : undefined;

  if (params.cliKind === "claude-code") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    if (params.ephemeral) args.push("--no-session-persistence");
    else if (resumeId) args.push("--resume", resumeId);
    if (params.allowWrite) args.push("--permission-mode", "acceptEdits");
    if (systemText) args.push("--append-system-prompt", systemText);
    if (useModel) args.push("--model", model);
    return { args, mode: "claude-json" };
  }
  if (params.cliKind === "codex") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = resumeId
      ? ["exec", "resume", "--json", "--skip-git-repo-check"]
      : ["exec", "--json", "--skip-git-repo-check"];
    if (params.ephemeral) args.push("--ephemeral");
    if (!resumeId) args.push("--sandbox", params.allowWrite ? "workspace-write" : "read-only");
    if (useModel) args.push("-m", model);
    if (resumeId) args.push(resumeId);
    // Bot 历史和系统提示可能很长，也不应出现在进程参数里。
    args.push("-");
    return { args, mode: "codex-json", stdin: fullPrompt };
  }
  if (params.cliKind === "openclaw") {
    const targetSessionId = !params.ephemeral ? (resumeId || params.ociraSessionId?.trim()) : undefined;
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    const args = ["agent", "--message", fullPrompt];
    if (targetSessionId) args.push("--session-id", targetSessionId);
    if (useModel) args.push("--model", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "opencode") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    if (!params.ephemeral) {
      const args = ["run", "--format", "json"];
      if (resumeId) args.push("--session", resumeId);
      if (useModel) args.push("-m", model);
      args.push(fullPrompt);
      return { args, mode: "opencode-json" };
    }
    const args = ["run", fullPrompt];
    if (useModel) args.push("-m", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "kimi-cli") {
    const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
    if (!params.ephemeral) {
      const args = ["-p", fullPrompt, "--output-format", "stream-json"];
      if (resumeId) args.push("--session", resumeId);
      if (useModel) args.push("-m", model);
      return { args, mode: "kimi-json" };
    }
    const args = ["-p", fullPrompt, "--output-format", "text"];
    if (useModel) args.push("-m", model);
    return { args, mode: "raw" };
  }
  if (params.cliKind === "antigravity") {
    if (isAntigravityCli(params.cliPath)) {
      // agy 从管道读取纯文本时自动进入 print 模式，不把 Bot 提示词和历史放进进程参数。
      const args = ["--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--print-timeout", "120s"];
      if (useModel) args.push("--model", model);
      if (resumeId) args.push("--conversation", resumeId);
      return { args, mode: "agy-json", stdin: !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt };
    }
    // 兼容桌面端 agentapi。new-conversation 不续接旧会话，须带上完整上下文。
    const history = resumeId ? buildPrompt({ ...params, cliSessionId: undefined }).prompt : prompt;
    const fullPrompt = systemText ? `${systemText}\n\n${history}` : history;
    const entry = path.basename(params.cliPath).replace(/\.(exe|cmd|bat|ps1)$/i, "");
    const args = entry === "agentapi" ? ["new-conversation"] : ["agentapi", "new-conversation"];
    if (useModel) args.push(`--model=${model}`);
    // 提示词放在 `--` 之后，避免以 - 开头的指令被解析成参数
    args.push("--", fullPrompt);
    return { args, mode: "antigravity-agentapi" };
  }
  // gemini-cli：用户对话走 stream-json 以记录并续接 session_id；内部探测保持纯文本
  const fullPrompt = !resumeId && systemText ? `${systemText}\n\n${prompt}` : prompt;
  if (!params.ephemeral) {
    const args = ["-p", fullPrompt, "--output-format", "stream-json"];
    if (resumeId) args.push("--resume", resumeId);
    if (useModel) args.push("-m", model);
    return { args, mode: "gemini-json" };
  }
  const args = ["-p", fullPrompt];
  if (useModel) args.push("-m", model);
  return { args, mode: "raw" };
}
