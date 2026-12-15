import React from "react";
import { Cloud, Cpu, KeyRound, Sparkles, Terminal } from "lucide-react";
import type { ModelBrandId } from "../lib/model-brand";

/** 简洁 Crisp 厂商 SVG 标识：本机引擎 kind / 模型品牌 / 分组 id 共用一套图标 */
export function ProviderBrandIcon({ id, size = 16 }: { id: string; size?: number }) {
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
  if (id === "openai") {
    // ChatGPT / OpenAI：六边形绳结
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M12 2.9 20 7.5v9L12 21.1 4 16.5v-9L12 2.9Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M12 7.2 16 9.5v5L12 16.8 8 14.5v-5L12 7.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "claude-code" || id === "anthropic") {
    // Claude / Anthropic：放射星芒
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
  if (id === "gemini-cli" || id === "google") {
    // Gemini / Google：四角星
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#4285F4]">
        <path
          d="M12 2.5C12.8 8.2 15.8 11.2 21.5 12c-5.7.8-8.7 3.8-9.5 9.5-.8-5.7-3.8-8.7-9.5-9.5 5.7-.8 8.7-3.8 9.5-9.5Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (id === "deepseek") {
    // DeepSeek：鲸鱼
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#4D6BFE]">
        <path
          d="M3.4 12.6c2.2 3.4 5.4 5.3 9.1 5.1 3.6-.2 6.6-2.4 7.9-5.6-1.4.8-2.7 1-3.8.6-1.2-.4-2-1.4-2.9-2.3-1-1-2.1-1.9-3.9-1.9-2 0-3.6.9-5 2.3l1.3 1.4c1-1 2.1-1.6 3.4-1.6 1 0 1.7.5 2.5 1.2-1.4.3-2.6.9-3.7 1.6-1.6 1-3.2.6-4.9-.8Z"
          fill="currentColor"
        />
        <circle cx="8.6" cy="11.7" r="0.9" fill="var(--surface, #fff)" />
      </svg>
    );
  }
  if (id === "qwen") {
    // 通义千问：圆环 + 尾笔
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#6E56CF]">
        <circle cx="11.7" cy="11.7" r="7.6" stroke="currentColor" strokeWidth="1.9" />
        <path d="M15.6 15.6 20 20" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <path d="M12 8.4a3.3 3.3 0 1 0 0 6.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (id === "kimi-cli" || id === "moonshot") {
    // Kimi / 月之暗面
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.75" />
        <path d="M9 7.5v9M15.5 7.5L10 12l5.5 4.5" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "zhipu") {
    // 智谱 GLM：圆角方块 + Z
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#2563EB]">
        <rect x="3.6" y="3.6" width="16.8" height="16.8" rx="5" stroke="currentColor" strokeWidth="1.7" />
        <path d="M8.6 8.7h6.8L8.6 15.3h6.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "doubao" || id === "bytedance") {
    // 豆包 / 字节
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
  if (id === "xai") {
    // Grok / xAI：斜切 X
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-fg">
        <path d="M5.5 18.5 18.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <path d="M9.6 5.7h8.6v8.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (id === "meta") {
    // Llama / Meta：羊驼头
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#0866FF]">
        <circle cx="12" cy="14.2" r="5.2" stroke="currentColor" strokeWidth="1.7" />
        <path
          d="M8.9 9.6c-.5-2.1.2-3.4 1.3-3.8 1 1 1.3 2.3 1.3 3.6M15.1 9.6c.5-2.1-.2-3.4-1.3-3.8-1 1-1.3 2.3-1.3 3.6"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="10.2" cy="14.2" r="1" fill="currentColor" />
        <circle cx="13.8" cy="14.2" r="1" fill="currentColor" />
      </svg>
    );
  }
  if (id === "mistral") {
    // Mistral：像素块 M
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[#FF7000]">
        <g fill="currentColor">
          <rect x="3.4" y="7" width="4.2" height="4.2" rx="0.9" />
          <rect x="8.6" y="10.6" width="4.2" height="4.2" rx="0.9" />
          <rect x="13.8" y="7" width="4.2" height="4.2" rx="0.9" />
          <rect x="3.4" y="13.4" width="4.2" height="4.2" rx="0.9" />
          <rect x="13.8" y="13.4" width="4.2" height="4.2" rx="0.9" />
        </g>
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

/** 模型品牌图标：按品牌 id 展示对应公司标识 */
export function ModelBrandIcon({ brand, size = 16 }: { brand: ModelBrandId; size?: number }) {
  return <ProviderBrandIcon id={brand} size={size} />;
}
