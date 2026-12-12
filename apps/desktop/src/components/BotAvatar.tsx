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
  color: string;
  bg: string;
  icon?: LucideIcon;
  mascot?: "cat" | "bear" | "frog" | "duck" | "octo" | "fox";
}

export const BOT_AVATAR_PRESETS: BotAvatarPreset[] = [
  // Orca 风格温暖角色插画头像（默认优先）
  { id: "cat", label: "黑耳精灵", labelEn: "Neko", color: "#3b82f6", bg: "#dbeafe", mascot: "cat" },
  { id: "bear", label: "棕熊管家", labelEn: "Bear", color: "#8b5a2b", bg: "#dbeafe", mascot: "bear" },
  { id: "frog", label: "青蛙测试", labelEn: "Frog", color: "#059669", bg: "#d1fae5", mascot: "frog" },
  { id: "duck", label: "小鸭开发", labelEn: "Duck", color: "#d97706", bg: "#fef3c7", mascot: "duck" },
  { id: "octo", label: "章鱼架构", labelEn: "Octo", color: "#9333ea", bg: "#f3e8ff", mascot: "octo" },
  { id: "fox", label: "赤狐巡检", labelEn: "Fox", color: "#ea580c", bg: "#ffedd5", mascot: "fox" },
  // 经典专业角色图标（兼容历史 Bot 与官方模板）
  { id: "bot", label: "通用助手", labelEn: "Assistant", icon: Bot, color: "#3b82f6", bg: "#eff6ff" },
  { id: "shield", label: "代码审查", labelEn: "Review", icon: ShieldCheck, color: "#2563eb", bg: "#eff6ff" },
  { id: "search", label: "根因排查", labelEn: "Investigate", icon: ScanSearch, color: "#7c3aed", bg: "#f5f3ff" },
  { id: "lock", label: "安全巡检", labelEn: "Security", icon: Lock, color: "#dc2626", bg: "#fef2f2" },
  { id: "flask", label: "测试分诊", labelEn: "Test & CI", icon: FlaskConical, color: "#d97706", bg: "#fffbeb" },
  { id: "rocket", label: "发布交付", labelEn: "Release", icon: Rocket, color: "#059669", bg: "#ecfdf5" },
  { id: "package", label: "依赖治理", labelEn: "Packages", icon: Package, color: "#0891b2", bg: "#ecfeff" },
  { id: "book", label: "文档知识", labelEn: "Docs", icon: BookOpen, color: "#4f46e5", bg: "#eef2ff" },
  { id: "target", label: "需求分诊", labelEn: "Triage", icon: Crosshair, color: "#db2777", bg: "#fdf2f8" },
  { id: "sun", label: "每日简报", labelEn: "Briefing", icon: Sun, color: "#ea580c", bg: "#fff7ed" },
  { id: "wrench", label: "工程运维", labelEn: "Ops", icon: Wrench, color: "#0d9488", bg: "#f0fdfa" },
  { id: "sparkles", label: "创意规划", labelEn: "Planning", icon: Sparkles, color: "#9333ea", bg: "#faf5ff" }
];

export const MASCOT_AVATAR_IDS = ["cat", "bear", "frog", "duck", "octo", "fox"] as const;

const PRESET_BY_ID = new Map(BOT_AVATAR_PRESETS.map((p) => [p.id, p]));

/** 兼容历史数据库中已存储的原生 Emoji，渲染时全部无缝映射为定制 SVG 徽章 */
const LEGACY_EMOJI_MAP: Record<string, string> = {
  "🤖": "cat",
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
  "🦉": "octo",
  "🐧": "cat"
};

export function normalizeBotAvatarId(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "cat";
  if (PRESET_BY_ID.has(trimmed)) return trimmed;
  return LEGACY_EMOJI_MAP[trimmed] ?? "cat";
}

export function resolveBotAvatar(raw?: string | null): BotAvatarPreset {
  return PRESET_BY_ID.get(normalizeBotAvatarId(raw)) ?? BOT_AVATAR_PRESETS[0];
}

/** 精致温暖的角色矢量插画（对齐 Orca 柔和角色头像质感） */
function MascotSvg({ kind, size }: { kind: NonNullable<BotAvatarPreset["mascot"]>; size: number }) {
  if (kind === "cat") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <path d="M11 21L13 10L21 16H27L35 10L37 21C39 24 39 36 33 40H15C9 36 9 24 11 21Z" fill="#334155" />
        <ellipse cx="24" cy="30" rx="12" ry="9.5" fill="#FEF3C7" />
        <circle cx="19" cy="27.5" r="2.2" fill="#1E293B" />
        <circle cx="29" cy="27.5" r="2.2" fill="#1E293B" />
        <circle cx="19.7" cy="26.8" r="0.7" fill="#FFF" />
        <circle cx="29.7" cy="26.8" r="0.7" fill="#FFF" />
        <ellipse cx="15.5" cy="30.5" rx="2" ry="1.2" fill="#FCA5A5" opacity="0.8" />
        <ellipse cx="32.5" cy="30.5" rx="2" ry="1.2" fill="#FCA5A5" opacity="0.8" />
        <path d="M22.5 31.2C23.3 32.3 24.7 32.3 25.5 31.2" stroke="#1E293B" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === "bear") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <circle cx="13" cy="17" r="6" fill="#784421" />
        <circle cx="35" cy="17" r="6" fill="#784421" />
        <circle cx="13" cy="17" r="3.2" fill="#FDE68A" />
        <circle cx="35" cy="17" r="3.2" fill="#FDE68A" />
        <rect x="10" y="15" width="28" height="26" rx="13" fill="#784421" />
        <ellipse cx="24" cy="29.5" rx="10" ry="8" fill="#FEF3C7" />
        <circle cx="18.5" cy="25.5" r="2" fill="#1E293B" />
        <circle cx="29.5" cy="25.5" r="2" fill="#1E293B" />
        <ellipse cx="24" cy="29" rx="2.6" ry="1.8" fill="#451A03" />
        <path d="M22 32C23.1 33.2 24.9 33.2 26 32" stroke="#451A03" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === "frog") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <circle cx="16" cy="17" r="6" fill="#34D399" />
        <circle cx="32" cy="17" r="6" fill="#34D399" />
        <circle cx="16" cy="17" r="3" fill="#FFFFFF" />
        <circle cx="32" cy="17" r="3" fill="#FFFFFF" />
        <circle cx="16.5" cy="17" r="1.6" fill="#0F172A" />
        <circle cx="32.5" cy="17" r="1.6" fill="#0F172A" />
        <rect x="10" y="19" width="28" height="21" rx="10.5" fill="#34D399" />
        <ellipse cx="24" cy="33" rx="10" ry="5.5" fill="#A7F3D0" />
        <path d="M19 29C21 31.8 27 31.8 29 29" stroke="#064E3B" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === "duck") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <path d="M22 10C24 8 27 9 26 13" stroke="#F59E0B" strokeWidth="3" strokeLinecap="round" />
        <rect x="11" y="13" width="26" height="27" rx="13" fill="#FDE047" />
        <circle cx="18.5" cy="24.5" r="2.1" fill="#1E293B" />
        <circle cx="29.5" cy="24.5" r="2.1" fill="#1E293B" />
        <ellipse cx="24" cy="29.5" rx="5.2" ry="3" fill="#FB923C" />
        <ellipse cx="14.5" cy="28" rx="2" ry="1.2" fill="#FDA4AF" opacity="0.7" />
        <ellipse cx="33.5" cy="28" rx="2" ry="1.2" fill="#FDA4AF" opacity="0.7" />
      </svg>
    );
  }
  if (kind === "octo") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <rect x="11" y="11" width="26" height="24" rx="12" fill="#C084FC" />
        <circle cx="15" cy="36" r="4" fill="#C084FC" />
        <circle cx="21" cy="37" r="4" fill="#A855F7" />
        <circle cx="27" cy="37" r="4" fill="#A855F7" />
        <circle cx="33" cy="36" r="4" fill="#C084FC" />
        <circle cx="19" cy="23.5" r="2.2" fill="#1E1B4B" />
        <circle cx="29" cy="23.5" r="2.2" fill="#1E1B4B" />
        <circle cx="19.6" cy="22.8" r="0.7" fill="#FFF" />
        <circle cx="29.6" cy="22.8" r="0.7" fill="#FFF" />
        <path d="M21.5 28C22.8 29.4 25.2 29.4 26.5 28" stroke="#1E1B4B" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  // fox
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <path d="M11 22L13 10L21 17H27L35 10L37 22C38 30 33 39 24 39C15 39 10 30 11 22Z" fill="#F97316" />
      <path d="M12.5 26C14.5 23 19 25 24 31C29 25 33.5 23 35.5 26C35 33 30 39 24 39C18 39 13 33 12.5 26Z" fill="#FFF7ED" />
      <circle cx="18.5" cy="25" r="2" fill="#1E293B" />
      <circle cx="29.5" cy="25" r="2" fill="#1E293B" />
      <ellipse cx="24" cy="31" rx="2.4" ry="1.7" fill="#1E293B" />
    </svg>
  );
}

const SIZE_STYLES = {
  xs: { box: "h-5 w-5 rounded-md", icon: 11, mascot: 18 },
  sm: { box: "h-6 w-6 rounded-lg", icon: 13, mascot: 22 },
  md: { box: "h-8 w-8 rounded-[10px]", icon: 15, mascot: 28 },
  lg: { box: "h-10 w-10 rounded-xl", icon: 19, mascot: 36 },
  xl: { box: "h-14 w-14 rounded-2xl", icon: 24, mascot: 48 },
  "2xl": { box: "h-16 w-16 rounded-[20px]", icon: 28, mascot: 56 }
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
  const Icon = preset.icon ?? Bot;
  const color = accentColor || preset.color;
  const spec = SIZE_STYLES[size];

  if (preset.mascot) {
    return (
      <span
        title={title}
        aria-hidden={title ? undefined : true}
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden shadow-[inset_0_0_0_1px_rgba(0,0,0,0.05)] ${spec.box} ${className}`}
        style={{ backgroundColor: preset.bg }}
      >
        <MascotSvg kind={preset.mascot} size={spec.mascot} />
      </span>
    );
  }

  return (
    <span
      title={title}
      aria-hidden={title ? undefined : true}
      className={`inline-flex shrink-0 items-center justify-center border ${spec.box} ${className}`}
      style={{
        backgroundColor: `${color}18`,
        borderColor: `${color}34`,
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
    <div className="grid grid-cols-6 gap-1.5">
      {BOT_AVATAR_PRESETS.map((preset) => {
        const active = currentId === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            title={preset.label}
            aria-label={preset.label}
            aria-pressed={active}
            onClick={() => onChange(preset.id)}
            className={`flex h-9 w-9 items-center justify-center rounded-xl transition-all ${
              active
                ? "scale-105 ring-2 ring-accent ring-offset-1 ring-offset-surface"
                : "opacity-85 hover:scale-105 hover:opacity-100"
            }`}
          >
            <BotAvatar avatar={preset.id} accentColor={preset.mascot ? undefined : accentColor} size="md" />
          </button>
        );
      })}
    </div>
  );
}
