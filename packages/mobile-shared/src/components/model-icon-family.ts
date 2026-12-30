/** Pure model-family resolver shared by mobile/Harmony official transparent icons. */
const MODEL_FAMILIES: ReadonlyArray<[RegExp, string]> = [
  [/claude|anthropic|sonnet|haiku|opus/i, "claude"],
  [/gemini|gemma/i, "gemini"],
  [/deepseek/i, "deepseek"],
  [/glm|zhipu|chatglm/i, "glm"],
  [/kimi|moonshot/i, "kimi"],
  [/qwen|dashscope|通义|qwq/i, "qwen"],
  [/doubao|豆包|seed[-.]/i, "doubao"],
  [/gpt|openai|codex|(?:^|\W)o[134](?:$|\W)/i, "openai"],
  [/grok|xai/i, "grok"],
  [/mistral|mixtral|codestral|pixtral/i, "mistral"],
  [/minimax|abab/i, "minimax"],
  [/llama|meta-llama/i, "meta"],
  [/hunyuan|混元/i, "hunyuan"],
  [/ernie|wenxin|文心/i, "wenxin"],
  [/step[-._]?\d|stepfun|阶跃/i, "stepfun"],
  [/(?:^|[\s/_-])yi[-._\d]|01\.ai/i, "yi"],
  [/spark|星火/i, "spark"],
  [/baichuan|百川/i, "baichuan"],
  [/command[-._]?[ar]|cohere/i, "cohere"],
  [/sonar|perplexity/i, "perplexity"],
  [/nova[-._]|bedrock/i, "bedrock"],
  [/azure/i, "azure"],
  [/siliconflow|siliconcloud/i, "siliconflow"],
  [/openrouter/i, "openrouter"],
  [/groq/i, "groq"],
  [/antigravity/i, "antigravity"],
  [/openclaw/i, "openclaw"],
  [/opencode/i, "opencode"],
  [/windsurf/i, "windsurf"],
  [/cursor/i, "cursor"],
  [/trae/i, "trae"],
  [/lm[-_]?studio/i, "lm-studio"],
  [/ollama/i, "ollama"],
  [/huggingface/i, "huggingface"]
];

export function resolveMobileModelIconKey(input: {
  id?: string | null;
  actualModelName?: string | null;
  displayName?: string | null;
}): string | null {
  const candidates = [input.actualModelName, input.id, input.displayName];
  for (const raw of candidates) {
    if (!raw) continue;
    const matched = MODEL_FAMILIES.find(([pattern]) => pattern.test(raw))?.[1];
    if (matched) return matched;
  }
  return null;
}
