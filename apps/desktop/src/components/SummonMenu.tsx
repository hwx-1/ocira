import React from "react";
import { AtSign, Layers, RefreshCw, Slash, X } from "lucide-react";
import type { BotInfo, LocalSkillView } from "@myagent/protocol-sdk";
import { BotAvatar } from "./BotAvatar";

export interface SummonMenuProps {
  trigger: "/" | "@";
  independentAgent?: boolean;
  query: string;
  skills?: LocalSkillView[];
  bots?: BotInfo[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelectSkill?: (skill: LocalSkillView) => void;
  onSelectBot?: (bot: BotInfo) => void;
  onRefreshSkills?: () => void;
  onClose: () => void;
}

/** 输入框上方弹出的召唤浮层：「/」召唤本机 Skill，「@」召唤 Bot */
export function SummonMenu({
  trigger,
  independentAgent,
  query,
  skills = [],
  bots = [],
  activeIndex,
  onActiveIndexChange,
  onSelectSkill,
  onSelectBot,
  onRefreshSkills,
  onClose
}: SummonMenuProps) {
  const isSkill = trigger === "/";

  return (
    <div
      role="listbox"
      aria-label={isSkill ? "召唤 Skill" : independentAgent ? "选择智能体" : "召唤 Bot"}
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 overflow-hidden rounded-2xl bg-surface shadow-[0_14px_40px_rgba(15,23,42,0.16)] ring-1 ring-line"
    >
      <div className="flex items-center justify-between bg-subtle/70 px-3 py-1.5 text-[11px] text-fg-muted">
        <span className="flex items-center gap-1.5 font-medium text-fg">
          {isSkill ? (
            <Slash size={12} className="text-accent" />
          ) : (
            <AtSign size={12} className="text-amber" />
          )}
          <span>{isSkill ? "召唤本机 Skill（仅本次生效）" : independentAgent ? "选择智能体 · 独立文本任务" : "召唤 Bot（仅本次生效）"}</span>
          {query && <span className="font-code text-fg-faint">· {trigger}{query}</span>}
        </span>
        <span className="flex items-center gap-2 text-[10.5px] text-fg-faint">
          {isSkill && onRefreshSkills && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              title="重新扫描本机安装的 Skills"
              onMouseDown={(e) => {
                e.preventDefault();
                onRefreshSkills();
              }}
            >
              <RefreshCw size={10} />
              <span>刷新</span>
            </button>
          )}
          <span>↑↓ 选择 · Enter 确认 · Esc 关闭</span>
        </span>
      </div>

      <div className="max-h-[260px] overflow-y-auto p-1">
        {isSkill ? (
          skills.length === 0 ? (
            <div className="px-3 py-4 text-center text-[12px] text-fg-faint">
              {query
                ? `没有匹配「${query}」的本机 Skill`
                : "未在本机发现已安装的 Skill（支持 ~/.agents/skills、~/.claude/skills、~/.codex/skills、~/.cursor/skills、~/.myagent/skills 等目录）"}
            </div>
          ) : (
            skills.map((skill, index) => {
              const active = index === activeIndex;
              return (
                <button
                  key={skill.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                    active ? "bg-active text-fg" : "text-fg hover:bg-hover"
                  }`}
                  onMouseEnter={() => onActiveIndexChange(index)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelectSkill?.(skill);
                  }}
                >
                  <Layers size={14} className="mt-0.5 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[12.5px] font-medium">
                      <span className="truncate font-code">/{skill.name}</span>
                      <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] font-normal text-fg-faint">
                        {skill.sourceLabel}
                      </span>
                    </span>
                    {skill.description && (
                      <span className="mt-0.5 block truncate text-[11px] text-fg-muted">
                        {skill.description}
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          )
        ) : bots.length === 0 ? (
          <div className="px-3 py-4 text-center text-[12px] text-fg-faint">
            {independentAgent ? "没有可用的匹配项，请通过输入框下方「智能体」新建或选择。" : query ? `没有匹配「${query}」的已启用 Bot` : "还没有可用的 Bot，可在左侧栏新建 Bot 后使用 @ 召唤"}
          </div>
        ) : (
          bots.map((bot, index) => {
            const active = index === activeIndex;
            return (
              <button
                key={bot.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active ? "bg-active text-fg" : "text-fg hover:bg-hover"
                }`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelectBot?.(bot);
                }}
              >
                <BotAvatar avatar={bot.avatar} size="sm" className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium">
                    <span className="truncate">@{bot.name}</span>
                    {bot.projectPath && (
                      <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] font-normal text-fg-faint">
                        项目专属
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-fg-muted">
                    {bot.persona || "在 SOUL.md 中定义职责与工作方式"}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>

      <div className="flex items-center justify-end px-2.5 py-1.5 text-[10.5px] text-fg-faint">
        <button
          type="button"
          className="hover:text-fg"
          onMouseDown={(e) => {
            e.preventDefault();
            onClose();
          }}
        >
          关闭
        </button>
      </div>
    </div>
  );
}

/** 单轮召唤 Bot 胶囊：通过 `@` 召唤，发送后自动清除。 */
export function TurnBotBadge({
  bot,
  onClear
}: {
  bot: BotInfo;
  onClear: () => void;
}) {
  return (
    <span
      className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-full bg-amber-bg px-2.5 text-[12px] font-medium text-amber"
      title={`本次消息将由 Bot「${bot.name}」执行，发送后自动清除`}
    >
      <BotAvatar avatar={bot.avatar} size="xs" />
      <span className="truncate">@{bot.name}</span>
      <button
        type="button"
        className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-black/10"
        title="取消本次 Bot 召唤"
        aria-label="取消本次 Bot 召唤"
        onClick={onClear}
      >
        <X size={11} />
      </button>
    </span>
  );
}

/** 单轮召唤 Skill 胶囊组：通过 `/` 召唤，支持同时挂载多个 Skill，发送后自动清除。 */
export function TurnSkillBadges({
  skills,
  onRemove
}: {
  skills: LocalSkillView[];
  onRemove: (skillId: string) => void;
}) {
  if (skills.length === 0) return null;
  return (
    <>
      {skills.map((skill) => (
        <span
          key={skill.id}
          className="inline-flex h-7 max-w-[240px] items-center gap-1 rounded-full bg-active px-2.5 text-[12px] font-medium text-fg"
          title={`本次消息将注入 Skill「/${skill.name}」（来源：${skill.sourceLabel}）`}
        >
          <Slash size={11} className="shrink-0 text-accent" />
          <span className="truncate font-code text-[11.5px]">{skill.name}</span>
          <button
            type="button"
            className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
            title={`移除 Skill /${skill.name}`}
            aria-label={`移除 Skill /${skill.name}`}
            onClick={() => onRemove(skill.id)}
          >
            <X size={11} />
          </button>
        </span>
      ))}
    </>
  );
}
