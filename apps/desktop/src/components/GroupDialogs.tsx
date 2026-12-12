import React, { useMemo, useState } from "react";
import { Check, GitBranch, Plus, Search, Sparkles, UserMinus, UserPlus, Users, X } from "lucide-react";
import type { BotInfo, GroupInfo, GroupMemberStatus, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";

const INPUT =
  "w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs text-fg outline-none focus:border-amber-border";
const PRIMARY_BTN =
  "inline-flex items-center justify-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "inline-flex items-center justify-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-[12px] font-medium text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";

const GROUP_PRESETS = [
  {
    id: "squad",
    label: "全栈攻坚小队",
    desc: "开发 + 审查 + 测试并行推进需求",
    suggestedName: "功能攻坚群",
    matchKeywords: ["全栈", "审查", "测试", "bug", "ci", "code", "review"]
  },
  {
    id: "review",
    label: "质量与安全评审组",
    desc: "代码审查 + 安全巡检 + 文档核对",
    suggestedName: "代码质量评审群",
    matchKeywords: ["审查", "安全", "文档", "review", "security", "docs"]
  },
  {
    id: "brainstorm",
    label: "方案讨论小组",
    desc: "多角色头脑风暴与架构评审",
    suggestedName: "方案评审讨论群",
    matchKeywords: ["产品", "项目", "简报", "issue", "架构", "planning"]
  }
];

export function GroupCreateDialog({
  bots,
  initialBotId,
  projects,
  onClose,
  onCreate
}: {
  bots: BotInfo[];
  initialBotId?: string;
  projects: ProjectInfo[];
  onClose: () => void;
  onCreate: (input: { name: string; projectPath: string; memberIds: string[] }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [projectPath, setProjectPath] = useState(projects[0]?.path ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(() => {
    const enabled = bots.filter((b) => b.enabled);
    if (initialBotId) enabled.sort((a, b) => Number(b.id === initialBotId) - Number(a.id === initialBotId));
    return enabled.slice(0, 3).map((b) => b.id);
  });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bots;
    return bots.filter((b) => `${b.name} ${b.persona}`.toLowerCase().includes(q));
  }, [bots, query]);

  const applyPreset = (preset: (typeof GROUP_PRESETS)[number]) => {
    setName(preset.suggestedName);
    const matched = bots
      .filter((b) => b.enabled && preset.matchKeywords.some((kw) => `${b.name} ${b.persona}`.toLowerCase().includes(kw)))
      .map((b) => b.id);
    if (matched.length > 0) setMemberIds(matched);
  };

  const toggleMember = (id: string) => {
    setMemberIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !projectPath || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name: name.trim(), projectPath, memberIds });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/35 p-4" onClick={onClose}>
      <form
        onSubmit={(e) => void submit(e)}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[min(640px,calc(100vh-48px))] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-[0_24px_80px_rgba(0,0,0,0.28)]"
      >
        <header className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <Users size={16} className="text-fg-muted" />
          <h3 className="text-sm font-semibold text-fg">新建多 Bot 协作群聊</h3>
          <div className="flex-1" />
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {/* 快捷模板 */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-fg-muted">
              <Sparkles size={12} />
              <span>快速组建模板</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {GROUP_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className="rounded-xl border border-line bg-subtle/40 p-2.5 text-left transition-colors hover:border-accent/60 hover:bg-hover/50"
                >
                  <div className="text-xs font-semibold text-fg">{preset.label}</div>
                  <div className="mt-0.5 text-[10.5px] leading-4 text-fg-faint">{preset.desc}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-fg-muted">群聊名称</label>
              <input
                className={INPUT}
                autoFocus
                required
                maxLength={60}
                placeholder="如：登录页重构攻坚群"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-fg-muted">关联项目</label>
              <select className={INPUT} value={projectPath} onChange={(e) => setProjectPath(e.target.value)}>
                {projects.length === 0 && <option value="">请先在左侧添加代码项目</option>}
                {projects.map((p) => (
                  <option key={p.path} value={p.path}>
                    {baseName(p.path)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 成员选择 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-fg-muted">
                选择进群 Bot（已选 {memberIds.length} 位）
              </span>
              <span className="inline-flex items-center gap-1 text-[10.5px] text-fg-faint">
                <GitBranch size={11} /> 派活模式自动独立 worktree 隔离
              </span>
            </div>

            {bots.length > 4 && (
              <div className="relative">
                <Search size={12} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
                <input
                  className={`${INPUT} pl-7`}
                  placeholder="搜索 Bot 名称或职责…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}

            <div className="grid max-h-[210px] grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
              {bots.length === 0 && (
                <div className="col-span-2 rounded-xl border border-dashed border-line py-6 text-center text-xs text-fg-faint">
                  还没有创建 Bot，请先到「Bots」面板创建你的机器人团队。
                </div>
              )}
              {filteredBots.map((bot) => {
                const checked = memberIds.includes(bot.id);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    aria-pressed={checked}
                    onClick={() => toggleMember(bot.id)}
                    className={`flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                      checked
                        ? "border-accent bg-accent/8 text-fg"
                        : "border-line bg-surface text-fg-muted hover:bg-hover/50"
                    }`}
                  >
                    <BotAvatar avatar={bot.avatar} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-fg">{bot.name}</span>
                        {!bot.enabled && (
                          <span className="rounded-full bg-active px-1.5 text-[9.5px] text-fg-faint">已暂停</span>
                        )}
                      </div>
                      <p className="mt-0.5 line-clamp-1 text-[10.5px] text-fg-faint">
                        {bot.persona || "在 SOUL.md 中定义职责"}
                      </p>
                    </div>
                    <span
                      className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                        checked ? "border-accent bg-accent text-accent-contrast" : "border-line-strong"
                      }`}
                    >
                      {checked && <Check size={10} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {error && <div className="rounded-lg border border-red/25 bg-red-bg px-3 py-2 text-xs text-red">{error}</div>}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button type="button" className={SECONDARY_BTN} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className={PRIMARY_BTN} disabled={busy || !name.trim() || !projectPath}>
            <Plus size={13} />
            {busy ? "创建中…" : "创建群聊"}
          </button>
        </footer>
      </form>
    </div>
  );
}

export function GroupMembersDialog({
  group,
  bots,
  statuses,
  onClose,
  onAddMember,
  onRemoveMember
}: {
  group: GroupInfo;
  bots: BotInfo[];
  statuses: GroupMemberStatus[];
  onClose: () => void;
  onAddMember: (botId: string) => Promise<void>;
  onRemoveMember: (botId: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const memberSet = useMemo(() => new Set(group.memberIds), [group.memberIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? bots.filter((b) => `${b.name} ${b.persona}`.toLowerCase().includes(q)) : bots;
    return [...list].sort((a, b) => Number(memberSet.has(b.id)) - Number(memberSet.has(a.id)));
  }, [bots, query, memberSet]);

  const toggle = async (botId: string, inGroup: boolean) => {
    if (busyId) return;
    setBusyId(botId);
    try {
      if (inGroup) await onRemoveMember(botId);
      else await onAddMember(botId);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/35 p-4" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[min(560px,calc(100vh-48px))] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-[0_24px_80px_rgba(0,0,0,0.28)]"
      >
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Users size={15} className="text-fg-muted" />
          <h3 className="text-sm font-semibold text-fg">群成员管理 · {group.name}</h3>
          <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-fg-muted">{group.memberIds.length}</span>
          <div className="flex-1" />
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="border-b border-line px-4 py-2.5">
          <div className="relative">
            <Search size={12} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
            <input
              className={`${INPUT} pl-7`}
              placeholder="搜索 Bot 添加或移出…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-3.5">
          {filtered.length === 0 && (
            <div className="py-8 text-center text-xs text-fg-faint">没有匹配的 Bot</div>
          )}
          {filtered.map((bot) => {
            const inGroup = memberSet.has(bot.id);
            const st = statuses.find((s) => s.botId === bot.id);
            const busy = busyId === bot.id;
            return (
              <div
                key={bot.id}
                className="flex items-center gap-2.5 rounded-xl border border-line bg-subtle/30 px-3 py-2"
              >
                <BotAvatar avatar={bot.avatar} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-fg">{bot.name}</span>
                    {!bot.enabled && (
                      <span className="rounded-full bg-active px-1.5 text-[9.5px] text-fg-faint">已暂停</span>
                    )}
                    {inGroup && st?.status === "running" && (
                      <span className="rounded-full bg-green-bg px-1.5 text-[9.5px] text-green">工作中</span>
                    )}
                  </div>
                  <p className="truncate text-[11px] text-fg-faint">{bot.persona || "在 SOUL.md 中设置职责"}</p>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyId)}
                  onClick={() => void toggle(bot.id, inGroup)}
                  className={
                    inGroup
                      ? "inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[11px] text-fg-muted hover:border-red/40 hover:text-red disabled:opacity-50"
                      : "inline-flex shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                  }
                >
                  {inGroup ? <UserMinus size={11} /> : <UserPlus size={11} />}
                  <span>{busy ? "处理中" : inGroup ? "移出" : "拉入"}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
