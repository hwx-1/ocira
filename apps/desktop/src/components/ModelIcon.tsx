import { Cloud, Cpu, KeyRound, Sparkles, Terminal } from "lucide-react";

const families: [RegExp, string][] = [
  [/claude|anthropic|sonnet|haiku|opus/i, "claude-code"],
  [/gemini|gemma/i, "gemini-cli"],
  [/deepseek/i, "deepseek"],
  [/glm|zhipu/i, "glm"],
  [/kimi|moonshot/i, "kimi-cli"],
  [/qwen|通义/i, "qwen"],
  [/doubao|豆包|seed[-.]/i, "doubao"],
  [/gpt|openai|codex|(?:^|\W)o[134](?:$|\W)/i, "codex"],
  [/ollama/i, "ollama"]
];

/** 只根据型号与来源选取随应用打包的图标，不向外部服务发送自定义模型名称。 */
export function ModelIcon({ name, fallback = "lm-studio", size = 15 }: { name: string; fallback?: string; size?: number }) {
  const family = families.find(([pattern]) => pattern.test(name))?.[1] ?? fallback;
  return <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true" data-model-icon={family}>
    <ProviderBrandIcon id={family} size={size} />
  </span>;
}

/** 简洁 Crisp 厂商 SVG 标识（对齐 Orca 左侧引擎图标栏） */
export function ProviderBrandIcon({ id, size = 16 }: { id: string; size?: number }) {
  if (id === "glm") {
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M2 3h10l-3 4H2zm12 0h8L10 21H2zm1 14h7v4H12z" />
    </svg>;
  }
  if (id === "deepseek") {
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="#4D6BFE" aria-hidden="true">
      <path d="M2 11c3-4 8-4 12 0l3 2c0-3-1-5-2-6 2 0 3 0 4 1 1-2 3-3 4-3 0 3-1 5-3 6-1 7-7 10-12 8-3-1-5-4-6-8Zm4 1a1 1 0 1 0 2 0 1 1 0 0 0-2 0Z" fillRule="evenodd" />
    </svg>;
  }
  if (id === "qwen") {
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#7657FA" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 2 3 5h6l-3 5 3 5h-6l-3 5-3-5H3l3-5-3-5h6Zm0 7-2 4h4Z" />
    </svg>;
  }
  if (id === "codex") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 2.75a4.6 4.6 0 0 1 4.1 2.52 4.6 4.6 0 0 1 3.74 6.23 4.6 4.6 0 0 1-1.92 6.95 4.6 4.6 0 0 1-5.92 2.8 4.6 4.6 0 0 1-4.1-2.52 4.6 4.6 0 0 1-3.74-6.23 4.6 4.6 0 0 1 1.92-6.95A4.6 4.6 0 0 1 12 2.75Z"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <circle cx="12" cy="12" r="2.75" stroke="currentColor" strokeWidth="1.75" />
      </svg>
    );
  }
  if (id === "claude-code") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#D97757]">
        <path
          d="M12 2.5v19M4.2 7.2l15.6 9.6M19.8 7.2L4.2 16.8M7.5 3.6l9 16.8M16.5 3.6l-9 16.8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (id === "gemini-cli") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#3B82F6]">
        <path
          d="M12 2.5C12.8 8.2 15.8 11.2 21.5 12c-5.7.8-8.7 3.8-9.5 9.5-.8-5.7-3.8-8.7-9.5-9.5 5.7-.8 8.7-3.8 9.5-9.5Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (id === "ollama") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M7.5 8.5V4.8c0-.8 1-.9 1.5-.3l2 2.3h2l2-2.3c.5-.6 1.5-.5 1.5.3v3.7a6 6 0 0 1 1.5 4c0 3.6-2.7 6.5-6 6.5s-6-2.9-6-6.5a6 6 0 0 1 1.5-4Z" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" />
        <circle cx="9.8" cy="12.2" r="1" fill="currentColor" />
        <circle cx="14.2" cy="12.2" r="1" fill="currentColor" />
      </svg>
    );
  }
  if (id === "lm-studio") {
    return <Cpu size={size} strokeWidth={1.8} className="text-fg" />;
  }
  if (id === "antigravity") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="agy-grad" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="55%" stopColor="#3B82F6" />
            <stop offset="100%" stopColor="#34A853" />
          </linearGradient>
        </defs>
        <path
          d="M12 3L4.2 20.2h3.15l1.75-4h5.8l1.75 4h3.15L12 3Zm-1.65 10.4L12 9.2l1.65 4.2h-3.3Z"
          fill="url(#agy-grad)"
        />
      </svg>
    );
  }
  if (id === "cursor") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M12 2.5L20.5 7.25v9.5L12 21.5 3.5 16.75v-9.5L12 2.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        <path d="M12 2.5v9.5m0 0l8.5-4.75M12 12L3.5 7.25m8.5 4.75v9.5" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M12 7.2l4.5 2.55-4.5 6.85-4.5-6.85L12 7.2Z" fill="currentColor" opacity="0.85" />
      </svg>
    );
  }
  if (id === "trae") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#10B981]">
        <rect x="3.5" y="4" width="17" height="16" rx="4" stroke="currentColor" strokeWidth="1.8" />
        <path d="M7.5 8.8h9M12 8.8v7.2" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
      </svg>
    );
  }
  if (id === "doubao") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#2563EB]">
        <path
          d="M12 3.2c4.8 0 8.5 3.5 8.5 8.1 0 4.5-3.4 8-8.1 8.4-.9.1-1.9.9-2.8 1.5-.3.2-.7 0-.6-.4l.3-1.4C5.8 18.4 3.5 15.2 3.5 11.3 3.5 6.7 7.2 3.2 12 3.2Z"
          stroke="currentColor"
          strokeWidth="1.8"
          fill="currentColor"
          fillOpacity="0.12"
        />
        <circle cx="9.2" cy="11" r="1.2" fill="currentColor" />
        <circle cx="14.8" cy="11" r="1.2" fill="currentColor" />
      </svg>
    );
  }
  if (id === "kimi-cli") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.75" />
        <path d="M9 7.5v9M15.5 7.5L10 12l5.5 4.5" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "openclaw" || id === "opencode") {
    return <Terminal size={size} strokeWidth={1.8} className="text-fg" />;
  }
  if (id === "byok") {
    return <KeyRound size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
  }
  if (id === "cloud") {
    return <Cloud size={size} strokeWidth={1.8} className="text-[#3B82F6]" />;
  }
  return <Sparkles size={size - 1} strokeWidth={1.8} className="text-fg-muted" />;
}
