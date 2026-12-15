import React from "react";
import rabbit3d from "../assets/bot-avatar-3d/rabbit.webp";
import fox3d from "../assets/bot-avatar-3d/fox.webp";
import sloth3d from "../assets/bot-avatar-3d/sloth.webp";
import bogoPortrait from "../assets/bot-avatar-3d/bogo.webp";
import clawhauserPortrait from "../assets/bot-avatar-3d/clawhauser.webp";
import gazellePortrait from "../assets/bot-avatar-3d/gazelle.webp";
import bellwetherPortrait from "../assets/bot-avatar-3d/bellwether.webp";
import lionheartPortrait from "../assets/bot-avatar-3d/lionheart.webp";
import bonniePortrait from "../assets/bot-avatar-3d/bonnie.webp";
import stuPortrait from "../assets/bot-avatar-3d/stu.webp";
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
import {
  botAvatarMotionDelayMs,
  shouldAnimateBotAvatar,
  type BotVisualState
} from "../lib/bot-avatar-state";

export type BotMascotKind = "cat" | "bear" | "frog" | "duck" | "octo" | "fox" | "rabbit" | "sloth";

export interface BotAvatarPreset {
  id: string;
  label: string;
  labelEn: string;
  color: string;
  bg: string;
  icon?: LucideIcon;
  mascot?: BotMascotKind;
  sprite?: string;
}

export const ANIMATED_3D_BOT_AVATARS = [
  { id: "rabbit-3d", label: "朱迪", labelEn: "Judy Hopps", color: "#2a9687", bg: "#e0f4f0", sprite: rabbit3d },
  { id: "fox-3d", label: "尼克", labelEn: "Nick Wilde", color: "#df672a", bg: "#fff0dc", sprite: fox3d },
  { id: "sloth-3d", label: "闪电", labelEn: "Flash", color: "#996452", bg: "#f5e8df", sprite: sloth3d },
  { id: "bogo-3d", label: "牛局长", labelEn: "Chief Bogo", color: "#4b6e88", bg: "#e4edf6", sprite: bogoPortrait },
  { id: "clawhauser-3d", label: "豹警官", labelEn: "Clawhauser", color: "#cf8234", bg: "#fff0d7", sprite: clawhauserPortrait },
  { id: "gazelle-3d", label: "夏奇羊", labelEn: "Gazelle", color: "#be4f75", bg: "#ffedf4", sprite: gazellePortrait },
  { id: "bellwether-3d", label: "羊副市长", labelEn: "Bellwether", color: "#9574ad", bg: "#f4eafa", sprite: bellwetherPortrait },
  { id: "lionheart-3d", label: "狮市长", labelEn: "Lionheart", color: "#b66b34", bg: "#f8eee1", sprite: lionheartPortrait },
  { id: "bonnie-3d", label: "兔妈妈", labelEn: "Bonnie Hopps", color: "#a16583", bg: "#f8ecf4", sprite: bonniePortrait },
  { id: "stu-3d", label: "兔爸爸", labelEn: "Stu Hopps", color: "#a47955", bg: "#f7ebdc", sprite: stuPortrait }
] as const satisfies readonly BotAvatarPreset[];

export const BOT_AVATAR_PRESETS: BotAvatarPreset[] = [
  ...ANIMATED_3D_BOT_AVATARS,
  // 拟人动物角色插画头像（默认优先，按岗位分配人格）
  { id: "cat", label: "黑耳精灵", labelEn: "Neko", color: "#3b82f6", bg: "#dbeafe", mascot: "cat" },
  { id: "bear", label: "棕熊管家", labelEn: "Bear", color: "#8b5a2b", bg: "#dbeafe", mascot: "bear" },
  { id: "frog", label: "青蛙测试", labelEn: "Frog", color: "#059669", bg: "#d1fae5", mascot: "frog" },
  { id: "duck", label: "小鸭开发", labelEn: "Duck", color: "#d97706", bg: "#fef3c7", mascot: "duck" },
  { id: "octo", label: "章鱼架构", labelEn: "Octo", color: "#9333ea", bg: "#f3e8ff", mascot: "octo" },
  { id: "fox", label: "赤狐巡检", labelEn: "Fox", color: "#ea580c", bg: "#ffedd5", mascot: "fox" },
  { id: "rabbit", label: "长耳兔调度", labelEn: "Rabbit", color: "#6366f1", bg: "#e7e9f8", mascot: "rabbit" },
  { id: "sloth", label: "树懒长任务", labelEn: "Sloth", color: "#8c6a4f", bg: "#efeae2", mascot: "sloth" },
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

/** 动物角色池：新建 Bot 按序号轮转分配，保证「不同 Bot 不同形象」而不是清一色的通用图标 */
export const MASCOT_AVATAR_IDS = ["cat", "bear", "frog", "duck", "octo", "fox", "rabbit", "sloth"] as const;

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
  "🐰": "rabbit",
  "🦥": "sloth",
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
  return PRESET_BY_ID.get(normalizeBotAvatarId(raw)) ?? PRESET_BY_ID.get("cat")!;
}

/**
 * 角色矢量插画。
 *
 * 结构约定（动效依赖，别随手改）：整张脸放进 `.ba-body`，只有眼睛单独进 `.ba-eyes`。
 * CSS 靠这两个 class 做「呼吸 / 打字抖动 / 眨眼 / 摇头」，拆成别的层级会让五官与身体脱节。
 */
function MascotSvg({ kind, size }: { kind: BotMascotKind; size: number }) {
  if (kind === "cat") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <path d="M11 21L13 10L21 16H27L35 10L37 21C39 24 39 36 33 40H15C9 36 9 24 11 21Z" fill="#334155" />
          <ellipse cx="24" cy="30" rx="12" ry="9.5" fill="#FEF3C7" />
          <g className="ba-eyes">
            <circle cx="19" cy="27.5" r="2.2" fill="#1E293B" />
            <circle cx="29" cy="27.5" r="2.2" fill="#1E293B" />
            <circle cx="19.7" cy="26.8" r="0.7" fill="#FFF" />
            <circle cx="29.7" cy="26.8" r="0.7" fill="#FFF" />
          </g>
          <ellipse cx="15.5" cy="30.5" rx="2" ry="1.2" fill="#FCA5A5" opacity="0.8" />
          <ellipse cx="32.5" cy="30.5" rx="2" ry="1.2" fill="#FCA5A5" opacity="0.8" />
          <path d="M22.5 31.2C23.3 32.3 24.7 32.3 25.5 31.2" stroke="#1E293B" strokeWidth="1.6" strokeLinecap="round" />
        </g>
      </svg>
    );
  }
  if (kind === "bear") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <circle cx="13" cy="17" r="6" fill="#784421" />
          <circle cx="35" cy="17" r="6" fill="#784421" />
          <circle cx="13" cy="17" r="3.2" fill="#FDE68A" />
          <circle cx="35" cy="17" r="3.2" fill="#FDE68A" />
          <rect x="10" y="15" width="28" height="26" rx="13" fill="#784421" />
          <ellipse cx="24" cy="29.5" rx="10" ry="8" fill="#FEF3C7" />
          <g className="ba-eyes">
            <circle cx="18.5" cy="25.5" r="2" fill="#1E293B" />
            <circle cx="29.5" cy="25.5" r="2" fill="#1E293B" />
          </g>
          <ellipse cx="24" cy="29" rx="2.6" ry="1.8" fill="#451A03" />
          <path d="M22 32C23.1 33.2 24.9 33.2 26 32" stroke="#451A03" strokeWidth="1.5" strokeLinecap="round" />
        </g>
      </svg>
    );
  }
  if (kind === "frog") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <circle cx="16" cy="17" r="6" fill="#34D399" />
          <circle cx="32" cy="17" r="6" fill="#34D399" />
          <circle cx="16" cy="17" r="3" fill="#FFFFFF" />
          <circle cx="32" cy="17" r="3" fill="#FFFFFF" />
          <g className="ba-eyes">
            <circle cx="16.5" cy="17" r="1.6" fill="#0F172A" />
            <circle cx="32.5" cy="17" r="1.6" fill="#0F172A" />
          </g>
          <rect x="10" y="19" width="28" height="21" rx="10.5" fill="#34D399" />
          <ellipse cx="24" cy="33" rx="10" ry="5.5" fill="#A7F3D0" />
          <path d="M19 29C21 31.8 27 31.8 29 29" stroke="#064E3B" strokeWidth="1.8" strokeLinecap="round" />
        </g>
      </svg>
    );
  }
  if (kind === "duck") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <path d="M22 10C24 8 27 9 26 13" stroke="#F59E0B" strokeWidth="3" strokeLinecap="round" />
          <rect x="11" y="13" width="26" height="27" rx="13" fill="#FDE047" />
          <g className="ba-eyes">
            <circle cx="18.5" cy="24.5" r="2.1" fill="#1E293B" />
            <circle cx="29.5" cy="24.5" r="2.1" fill="#1E293B" />
          </g>
          <ellipse cx="24" cy="29.5" rx="5.2" ry="3" fill="#FB923C" />
          <ellipse cx="14.5" cy="28" rx="2" ry="1.2" fill="#FDA4AF" opacity="0.7" />
          <ellipse cx="33.5" cy="28" rx="2" ry="1.2" fill="#FDA4AF" opacity="0.7" />
        </g>
      </svg>
    );
  }
  if (kind === "octo") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <rect x="11" y="11" width="26" height="24" rx="12" fill="#C084FC" />
          <circle cx="15" cy="36" r="4" fill="#C084FC" />
          <circle cx="21" cy="37" r="4" fill="#A855F7" />
          <circle cx="27" cy="37" r="4" fill="#A855F7" />
          <circle cx="33" cy="36" r="4" fill="#C084FC" />
          <g className="ba-eyes">
            <circle cx="19" cy="23.5" r="2.2" fill="#1E1B4B" />
            <circle cx="29" cy="23.5" r="2.2" fill="#1E1B4B" />
            <circle cx="19.6" cy="22.8" r="0.7" fill="#FFF" />
            <circle cx="29.6" cy="22.8" r="0.7" fill="#FFF" />
          </g>
          <path d="M21.5 28C22.8 29.4 25.2 29.4 26.5 28" stroke="#1E1B4B" strokeWidth="1.6" strokeLinecap="round" />
        </g>
      </svg>
    );
  }
  if (kind === "fox") {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <path d="M11 22L13 10L21 17H27L35 10L37 22C38 30 33 39 24 39C15 39 10 30 11 22Z" fill="#F97316" />
          <path d="M12.5 26C14.5 23 19 25 24 31C29 25 33.5 23 35.5 26C35 33 30 39 24 39C18 39 13 33 12.5 26Z" fill="#FFF7ED" />
          <g className="ba-eyes">
            <circle cx="18.5" cy="25" r="2" fill="#1E293B" />
            <circle cx="29.5" cy="25" r="2" fill="#1E293B" />
          </g>
          <ellipse cx="24" cy="31" rx="2.4" ry="1.7" fill="#1E293B" />
        </g>
      </svg>
    );
  }
  if (kind === "rabbit") {
    // 长耳调度：长耳朵是最主要的小尺寸辨识特征，耳朵与头留 8% 安全边距不贴边
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <g className="ba-body">
          <g transform="rotate(-9 17 13)">
            <ellipse cx="17" cy="13" rx="3.7" ry="9.6" fill="#D7DEE7" />
            <ellipse cx="17" cy="13.6" rx="1.8" ry="6.6" fill="#F7C6D4" />
          </g>
          <g transform="rotate(9 31 13)">
            <ellipse cx="31" cy="13" rx="3.7" ry="9.6" fill="#D7DEE7" />
            <ellipse cx="31" cy="13.6" rx="1.8" ry="6.6" fill="#F7C6D4" />
          </g>
          <rect x="10" y="17" width="28" height="24" rx="12" fill="#D7DEE7" />
          <ellipse cx="24" cy="31" rx="8.6" ry="7" fill="#F8FAFC" />
          <g className="ba-eyes">
            <circle cx="18.6" cy="26.5" r="2.2" fill="#4C1D95" />
            <circle cx="29.4" cy="26.5" r="2.2" fill="#4C1D95" />
            <circle cx="19.3" cy="25.8" r="0.72" fill="#FFF" />
            <circle cx="30.1" cy="25.8" r="0.72" fill="#FFF" />
          </g>
          <ellipse cx="24" cy="29.6" rx="2" ry="1.5" fill="#E48AA6" />
          <rect x="22.5" y="32.6" width="1.5" height="2.7" rx="0.7" fill="#FFFFFF" />
          <rect x="24.4" y="32.6" width="1.5" height="2.7" rx="0.7" fill="#FFFFFF" />
          <path d="M14.6 29.4L10.4 28.4M14.6 31.8L10.6 32.4M33.4 29.4L37.6 28.4M33.4 31.8L37.4 32.4" stroke="#B6C2D1" strokeWidth="0.9" strokeLinecap="round" />
        </g>
      </svg>
    );
  }
  // sloth 树懒长任务：永远半眯的眼睛比动作更能说明「慢，但会跑完」
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <g className="ba-body">
        <path d="M24 15C24 12.4 25.6 10.6 27.4 9.8" stroke="#8C6A4F" strokeWidth="1.9" strokeLinecap="round" />
        <rect x="9.5" y="14" width="29" height="26" rx="13" fill="#B08968" />
        <ellipse cx="24" cy="29" rx="11.4" ry="9" fill="#F5E6D3" />
        <ellipse cx="18.4" cy="26.2" rx="4.5" ry="4.1" fill="#A47C58" />
        <ellipse cx="29.6" cy="26.2" rx="4.5" ry="4.1" fill="#A47C58" />
        <g className="ba-eyes">
          <circle cx="18.4" cy="26.2" r="2.5" fill="#FFFFFF" />
          <circle cx="29.6" cy="26.2" r="2.5" fill="#FFFFFF" />
          <circle cx="18.4" cy="26.4" r="1.5" fill="#3F2A1D" />
          <circle cx="29.6" cy="26.4" r="1.5" fill="#3F2A1D" />
        </g>
        <ellipse cx="24" cy="30.6" rx="2.1" ry="1.6" fill="#4A3524" />
        <path d="M21.4 33.2C22.6 34.7 25.4 34.7 26.6 33.2" stroke="#4A3524" strokeWidth="1.4" strokeLinecap="round" />
      </g>
    </svg>
  );
}

const SIZE_STYLES = {
  xs: { box: "h-5 w-5 rounded-md", px: 20, icon: 11, mascot: 18 },
  sm: { box: "h-6 w-6 rounded-lg", px: 24, icon: 13, mascot: 22 },
  md: { box: "h-8 w-8 rounded-[10px]", px: 32, icon: 15, mascot: 28 },
  lg: { box: "h-10 w-10 rounded-xl", px: 40, icon: 19, mascot: 36 },
  xl: { box: "h-14 w-14 rounded-2xl", px: 56, icon: 24, mascot: 48 },
  "2xl": { box: "h-16 w-16 rounded-[20px]", px: 64, icon: 28, mascot: 56 }
} as const;

export type BotAvatarSize = keyof typeof SIZE_STYLES;

export function BotAvatar({
  avatar,
  accentColor,
  size = "md",
  className = "",
  title,
  state = "idle",
  animated = true
}: {
  avatar?: string | null;
  accentColor?: string | null;
  size?: BotAvatarSize;
  className?: string;
  title?: string;
  /** 由任务运行时推导后透传，组件内部不猜状态；缺省按空闲处理 */
  state?: BotVisualState;
  /** 列表超出同屏动效预算时传 false，降级为静态首帧 */
  animated?: boolean;
}) {
  const preset = resolveBotAvatar(avatar);
  const Icon = preset.icon ?? Bot;
  const color = accentColor || preset.color;
  const spec = SIZE_STYLES[size];
  const motion = shouldAnimateBotAvatar({ state, sizePx: spec.px, animated });
  const hostRef = React.useRef<HTMLSpanElement | null>(null);
  // 默认按「在视口内」渲染：首帧即播放，不会出现先静态再跳动的闪烁
  const [inView, setInView] = React.useState(true);

  React.useEffect(() => {
    if (!motion) return undefined;
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return undefined;
    // 滚出视口就停：长列表里没人看的头像不需要继续消耗合成层
    const observer = new IntersectionObserver(
      (entries) => setInView(entries.some((entry) => entry.isIntersecting)),
      { rootMargin: "80px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [motion]);

  // 数据属性驱动 CSS：状态与动效开关全部落在 data-* 上，
  // 动效完全由样式表决定，React 侧不产生任何定时器或帧回调。
  const motionProps = {
    "data-avatar": preset.id,
    "data-state": state,
    "data-motion": motion && inView ? "on" : "off"
  } as const;
  const motionVars = { "--ba-delay": `${botAvatarMotionDelayMs(preset.id)}ms` } as React.CSSProperties;

  if (preset.sprite) {
    return (
      <span
        ref={hostRef}
        title={title}
        aria-hidden={title ? undefined : true}
        {...motionProps}
        data-renderer="3d-sprite"
        className={`bot-avatar relative inline-flex shrink-0 overflow-hidden ${spec.box} ${className}`}
        style={{ backgroundColor: preset.bg, ...motionVars }}
      >
        <img
          src={preset.sprite}
          className="ba-3d-strip"
          alt=""
          decoding="async"
          draggable={false}
        />
      </span>
    );
  }

  if (preset.mascot) {
    return (
      <span
        ref={hostRef}
        title={title}
        aria-hidden={title ? undefined : true}
        {...motionProps}
        className={`bot-avatar inline-flex shrink-0 items-center justify-center overflow-hidden shadow-[inset_0_0_0_1px_rgba(0,0,0,0.05)] ${spec.box} ${className}`}
        style={{ backgroundColor: preset.bg, ...motionVars }}
      >
        <MascotSvg kind={preset.mascot} size={spec.mascot} />
      </span>
    );
  }

  return (
    <span
      ref={hostRef}
      title={title}
      aria-hidden={title ? undefined : true}
      {...motionProps}
      className={`bot-avatar inline-flex shrink-0 items-center justify-center border ${spec.box} ${className}`}
      style={{
        backgroundColor: `${color}18`,
        borderColor: `${color}34`,
        color,
        ...motionVars
      }}
    >
      <Icon size={spec.icon} strokeWidth={2} aria-hidden="true" />
    </span>
  );
}

/** A single sprite drives both the recessed portrait and the foreground window.
 * The foreground may leave the frame, but never the dedicated preview stage. */
export function BotAvatarPopPreview({ preset, label }: { preset: BotAvatarPreset; label: string }) {
  if (!preset.sprite) return null;
  const art = preset.sprite;
  return (
    <div
      className="ba-pop"
      role="img"
      aria-label={label}
      data-preview-avatar={preset.id}
      style={{ "--ba-pop-tint": preset.color } as React.CSSProperties}
    >
      <span className="ba-pop-glow" aria-hidden="true" />
      <span className="ba-pop-deck" aria-hidden="true">
        <span className="ba-pop-portal">
          <img className="ba-pop-strip" src={art} alt="" draggable={false} />
        </span>
        <span className="ba-pop-foreground">
          <img className="ba-pop-strip" src={art} alt="" draggable={false} />
        </span>
      </span>
    </div>
  );
}

export function BotAvatarPicker({
  value,
  onChange,
  accentColor,
  isEn = false
}: {
  value: string;
  onChange: (id: string) => void;
  accentColor?: string | null;
  isEn?: boolean;
}) {
  const currentId = normalizeBotAvatarId(value);
  const [hoverId, setHoverId] = React.useState<string | null>(null);
  const [focusId, setFocusId] = React.useState<string | null>(null);
  const previewId = hoverId ?? focusId;
  const preview = ANIMATED_3D_BOT_AVATARS.find((preset) => preset.id === (previewId ?? currentId))
    ?? ANIMATED_3D_BOT_AVATARS.find((preset) => preset.id === currentId)
    ?? ANIMATED_3D_BOT_AVATARS[0];
  const renderPreset = (preset: BotAvatarPreset) => {
    const active = currentId === preset.id;
    const animate = preset.sprite ? (previewId ?? currentId) === preset.id : active;
    const label = isEn ? preset.labelEn : preset.label;
    return (
      <button
        key={preset.id}
        type="button"
        title={label}
        aria-label={label}
        aria-pressed={active}
        onClick={() => onChange(preset.id)}
        onPointerEnter={(event) => { if (event.pointerType === "mouse") setHoverId(preset.id); }}
        onPointerLeave={() => setHoverId(null)}
        onFocus={() => setFocusId(preset.id)}
        onBlur={() => setFocusId(null)}
        className={`flex min-w-0 flex-col items-center justify-center gap-1 rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-accent ${preset.sprite ? "px-1 py-1.5" : "h-9 w-9"} ${
          active ? "ring-2 ring-accent ring-offset-1 ring-offset-surface" : "hover:bg-subtle"
        }`}
      >
        <BotAvatar
          avatar={preset.id}
          accentColor={preset.mascot || preset.sprite ? undefined : accentColor}
          size={preset.sprite ? "lg" : "md"}
          state={preset.sprite ? "idle" : active ? "working" : "idle"}
          animated={animate}
        />
        {preset.sprite && <span className="max-w-full truncate text-[10px] text-fg-muted">{label}</span>}
      </button>
    );
  };

  return (
    <div className="space-y-3">
      <div>
        <div className="mb-2 text-[11px] font-semibold text-fg">{isEn ? "Zootopia portraits" : "《疯狂动物城》动态头像"}</div>
        <BotAvatarPopPreview key={preview.id} preset={preview}
          label={isEn ? `Depth preview: ${preview.labelEn}` : `出屏预览：${preview.label}`} />
        <div className="grid grid-cols-5 gap-1.5">{ANIMATED_3D_BOT_AVATARS.map(renderPreset)}</div>
      </div>
      <div>
        <div className="mb-2 text-[11px] font-medium text-fg-faint">{isEn ? "Classic avatars" : "经典头像"}</div>
        <div className="grid grid-cols-6 gap-1.5">{BOT_AVATAR_PRESETS.filter((preset) => !preset.sprite).map(renderPreset)}</div>
      </div>
    </div>
  );
}
