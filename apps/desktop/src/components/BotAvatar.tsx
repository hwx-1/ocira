import React from "react";
import { Check } from "lucide-react";
import { BOT_AVATAR_IDS, normalizeBotAvatarId, type BotAvatarId } from "@myagent/protocol-sdk";
import bot from "../assets/bot-avatars/bot.webp";
import shield from "../assets/bot-avatars/shield.webp";
import search from "../assets/bot-avatars/search.webp";
import lock from "../assets/bot-avatars/lock.webp";
import flask from "../assets/bot-avatars/flask.webp";
import rocket from "../assets/bot-avatars/rocket.webp";
import packages from "../assets/bot-avatars/package.webp";
import book from "../assets/bot-avatars/book.webp";
import target from "../assets/bot-avatars/target.webp";
import sun from "../assets/bot-avatars/sun.webp";
import wrench from "../assets/bot-avatars/wrench.webp";
import sparkles from "../assets/bot-avatars/sparkles.webp";
import { botAvatarMotionDelayMs, shouldAnimateBotAvatar, type BotVisualState } from "../lib/bot-avatar-state";

export { normalizeBotAvatarId };

const portraits = {
  bot:      { src: bot,      label: "阿扣", labelEn: "Kou",   role: "通用助手", roleEn: "Assistant",    bg: "#ffda74" },
  shield:   { src: shield,   label: "明镜", labelEn: "Miro",  role: "代码审查", roleEn: "Code review",  bg: "#9fcde9" },
  search:   { src: search,   label: "寻寻", labelEn: "Pip",   role: "根因排查", roleEn: "Investigation", bg: "#b8ddc7" },
  lock:     { src: lock,     label: "岩叔", labelEn: "Rock",  role: "安全巡检", roleEn: "Security",     bg: "#fcbb8c" },
  flask:    { src: flask,    label: "跳点", labelEn: "Dot",   role: "测试分诊", roleEn: "Test triage",  bg: "#bfabde" },
  rocket:   { src: rocket,   label: "阿渡", labelEn: "Pilot", role: "发布交付", roleEn: "Release",      bg: "#69c0dc" },
  package:  { src: packages, label: "榫榫", labelEn: "Tenon", role: "依赖治理", roleEn: "Dependencies", bg: "#f7ea99" },
  book:     { src: book,     label: "绒卷", labelEn: "Folio", role: "文档知识", roleEn: "Documentation", bg: "#75a2de" },
  target:   { src: target,   label: "听听", labelEn: "Echo",  role: "需求分诊", roleEn: "Intake",       bg: "#df9696" },
  sun:      { src: sun,      label: "早早", labelEn: "Pico",  role: "每日简报", roleEn: "Daily brief",  bg: "#a0cded" },
  wrench:   { src: wrench,   label: "扳手", labelEn: "Otto",  role: "工程运维", roleEn: "Operations",   bg: "#fbad60" },
  sparkles: { src: sparkles, label: "点子", labelEn: "Muse",  role: "创意规划", roleEn: "Planning",     bg: "#a8d4b4" }
} satisfies Record<BotAvatarId, { src: string; label: string; labelEn: string; role: string; roleEn: string; bg: string }>;

export const BOT_AVATAR_PRESETS = BOT_AVATAR_IDS.map(id => ({ id, ...portraits[id] }));
export function resolveBotAvatar(raw?: string | null) {
  const id = normalizeBotAvatarId(raw);
  return { id, ...portraits[id] };
}

const SIZE_STYLES = {
  xs: { box: "h-5 w-5 rounded-md", px: 20 },
  sm: { box: "h-6 w-6 rounded-lg", px: 24 },
  md: { box: "h-8 w-8 rounded-[10px]", px: 32 },
  lg: { box: "h-10 w-10 rounded-xl", px: 40 },
  xl: { box: "h-14 w-14 rounded-2xl", px: 56 },
  "2xl": { box: "h-16 w-16 rounded-[20px]", px: 64 }
} as const;
export type BotAvatarSize = keyof typeof SIZE_STYLES;

export function BotAvatar({
  avatar, accentColor, size = "md", className = "", title, state = "idle", animated = true
}: {
  avatar?: string | null;
  accentColor?: string | null;
  size?: BotAvatarSize;
  className?: string;
  title?: string;
  state?: BotVisualState;
  animated?: boolean;
}) {
  const { id, src, label, bg } = resolveBotAvatar(avatar);
  const spec = SIZE_STYLES[size];
  const motion = shouldAnimateBotAvatar({ state, sizePx: spec.px, animated });
  const host = React.useRef<HTMLSpanElement>(null);
  const [inView, setInView] = React.useState(true);
  const [failed, setFailed] = React.useState<BotAvatarId>();
  React.useEffect(() => {
    if (!motion || !host.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin: "80px" });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [motion]);

  return (
    <span
      ref={host}
      title={title}
      role={title ? "img" : undefined}
      aria-label={title || undefined}
      aria-hidden={title ? undefined : true}
      data-avatar={id}
      data-state={state}
      data-motion={motion && inView ? "on" : "off"}
      className={`bot-avatar relative inline-flex shrink-0 items-center justify-center overflow-hidden ${spec.box} ${className}`}
      style={{
        backgroundColor: bg, "--ba-accent": accentColor || undefined,
        "--ba-delay": motion ? `${botAvatarMotionDelayMs(id)}ms` : undefined
      } as React.CSSProperties}
    >
      {failed === id ? (
        <span className="font-semibold text-slate-900" style={{ fontSize: spec.px * 0.48 }}>{label[0]}</span>
      ) : (
        <img key={id} src={src} width={spec.px} height={spec.px} alt="" draggable={false} decoding="async"
          onError={() => setFailed(id)} className="block h-full w-full object-cover" />
      )}
    </span>
  );
}

export function BotAvatarPicker({
  value, onChange, accentColor, isEn = false
}: {
  value: string;
  onChange: (id: BotAvatarId) => void;
  accentColor?: string | null;
  isEn?: boolean;
}) {
  const current = normalizeBotAvatarId(value);
  const [hover, setHover] = React.useState<BotAvatarId>();
  const [focus, setFocus] = React.useState<BotAvatarId>();
  const preview = resolveBotAvatar(hover ?? focus ?? current);
  const collection = isEn ? "Ocira Button Crew" : "Ocira 笑扣小队";
  return (
    <div role="group" aria-label={collection}>
      <div className="mb-3 flex items-center gap-3 border-b border-line pb-3" data-preview-avatar={preview.id}>
        <BotAvatar avatar={preview.id} size="2xl" />
        <div className="min-w-0">
          <div className="text-[11px] text-fg-muted">{collection}</div>
          <div className="text-base font-semibold text-fg">{isEn ? preview.labelEn : preview.label}</div>
          <div className="text-xs text-fg-muted">{isEn ? preview.roleEn : preview.role}</div>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-x-1 gap-y-2">
        {BOT_AVATAR_PRESETS.map(preset => {
          const selected = current === preset.id;
          const label = isEn ? preset.labelEn : preset.label;
          const description = label + " · " + (isEn ? preset.roleEn : preset.role);
          return (
            <button key={preset.id} type="button" title={description} aria-label={description} aria-pressed={selected}
              className="group flex min-w-0 flex-col items-center gap-1 rounded-xl py-1 hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent"
              onClick={() => { setHover(undefined); onChange(preset.id); }}
              onPointerEnter={event => { if (event.pointerType === "mouse") setHover(preset.id); }}
              onPointerLeave={() => setHover(undefined)}
              onFocus={() => { setHover(undefined); setFocus(preset.id); }}
              onBlur={() => setFocus(undefined)}>
              <span className="relative inline-flex">
                <BotAvatar avatar={preset.id} size="lg" className={selected ? "outline-2 outline-offset-2 outline-fg group-focus-visible:outline-0" : ""} />
                {selected && <span aria-hidden="true" style={{ backgroundColor: accentColor || "#cc4128" }}
                  className="absolute -right-1 -bottom-1 grid h-4 w-4 place-items-center rounded-full ring-2 ring-surface">
                  <Check size={11} strokeWidth={3} className="text-white" />
                </span>}
              </span>
              <span className={`text-[11px] ${selected ? "font-semibold text-fg" : "text-fg-muted"}`}>{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
