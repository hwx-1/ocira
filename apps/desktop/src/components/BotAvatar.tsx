import React from "react";
import {
  BookOpen,
  Bot,
  Crosshair,
  FlaskConical,
  Lock,
  Package,
  Rocket,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  Sun,
  Wrench,
  type LucideIcon
} from "lucide-react";

export interface BotAvatarPreset {
  id: string;
  label: string;
  labelEn: string;
  icon: LucideIcon;
  color: string;
}

export const BOT_AVATAR_PRESETS: BotAvatarPreset[] = [
  { id: "bot", label: "通用助手", labelEn: "Assistant", icon: Bot, color: "#3b82f6" },
  { id: "shield", label: "代码审查", labelEn: "Review", icon: ShieldCheck, color: "#3b82f6" },
  { id: "search", label: "根因排查", labelEn: "Investigate", icon: ScanSearch, color: "#8b5cf6" },
  { id: "lock", label: "安全巡检", labelEn: "Security", icon: Lock, color: "#ef4444" },
  { id: "flask", label: "测试分诊", labelEn: "Test & CI", icon: FlaskConical, color: "#f59e0b" },
  { id: "rocket", label: "发布交付", labelEn: "Release", icon: Rocket, color: "#10b981" },
  { id: "package", label: "依赖治理", labelEn: "Packages", icon: Package, color: "#06b6d4" },
  { id: "book", label: "文档知识", labelEn: "Docs", icon: BookOpen, color: "#6366f1" },
  { id: "target", label: "需求分诊", labelEn: "Triage", icon: Crosshair, color: "#ec4899" },
  { id: "sun", label: "每日简报", labelEn: "Briefing", icon: Sun, color: "#f97316" },
  { id: "wrench", label: "工程运维", labelEn: "Ops", icon: Wrench, color: "#14b8a6" },
  { id: "sparkles", label: "创意规划", labelEn: "Planning", icon: Sparkles, color: "#a855f7" }
];

const PRESET_BY_ID = new Map(BOT_AVATAR_PRESETS.map((p) => [p.id, p]));

/** 兼容历史数据库中已存储的原生 Emoji，渲染时全部无缝映射为定制 SVG 徽章 */
const LEGACY_EMOJI_MAP: Record<string, string> = {
  "🤖": "bot",
  "🛡️": "shield",
  "🛡": "shield",
  "🔍": "search",
  "🔒": "lock",
  "🧪": "flask",
  "🚀": "rocket",
  "📦": "package",
  "📚": "book",
  "🎯": "target",
  "☀️": "sun",
  "☀": "sun",
  "🛠️": "wrench",
  "🛠": "wrench",
  "🎨": "sparkles",
  "🦉": "sparkles",
  "🐧": "bot"
};

export function normalizeBotAvatarId(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "bot";
  if (PRESET_BY_ID.has(trimmed)) return trimmed;
  return LEGACY_EMOJI_MAP[trimmed] ?? "bot";
}

export function resolveBotAvatar(raw?: string | null): BotAvatarPreset {
  return PRESET_BY_ID.get(normalizeBotAvatarId(raw)) ?? BOT_AVATAR_PRESETS[0];
}

const SIZE_STYLES = {
  xs: { box: "h-4 w-4 rounded", icon: 10 },
  sm: { box: "h-5 w-5 rounded-md", icon: 12 },
  md: { box: "h-7 w-7 rounded-lg", icon: 14 },
  lg: { box: "h-9 w-9 rounded-xl", icon: 18 },
  xl: { box: "h-12 w-12 rounded-2xl", icon: 22 }
} as const;

export function BotAvatar({
  avatar,
  accentColor,
  size = "md",
  className = "",
  title
}: {
  avatar?: string | null;
  accentColor?: string | null;
  size?: keyof typeof SIZE_STYLES;
  className?: string;
  title?: string;
}) {
  const preset = resolveBotAvatar(avatar);
  const Icon = preset.icon;
  const color = accentColor || preset.color;
  const spec = SIZE_STYLES[size];

  return (
    <span
      title={title}
      aria-hidden={title ? undefined : true}
      className={`inline-flex shrink-0 items-center justify-center border ${spec.box} ${className}`}
      style={{
        backgroundColor: `${color}18`,
        borderColor: `${color}38`,
        color
      }}
    >
      <Icon size={spec.icon} strokeWidth={2} aria-hidden="true" />
    </span>
  );
}

export function BotAvatarPicker({
  value,
  onChange,
  accentColor
}: {
  value: string;
  onChange: (id: string) => void;
  accentColor?: string | null;
}) {
  const currentId = normalizeBotAvatarId(value);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {BOT_AVATAR_PRESETS.map((preset) => {
        const Icon = preset.icon;
        const active = currentId === preset.id;
        const color = active && accentColor ? accentColor : preset.color;
        return (
          <button
            key={preset.id}
            type="button"
            title={preset.label}
            aria-label={preset.label}
            aria-pressed={active}
            onClick={() => onChange(preset.id)}
            className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-all ${
              active ? "scale-105 shadow-2xs" : "border-line bg-surface text-fg-muted hover:bg-hover hover:text-fg"
            }`}
            style={
              active
                ? { backgroundColor: `${color}1c`, borderColor: color, color }
                : undefined
            }
          >
            <Icon size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}
