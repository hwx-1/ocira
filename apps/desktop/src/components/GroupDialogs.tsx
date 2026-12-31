import React, { useId, useMemo, useState } from "react";
import { Check, FolderGit2, FolderOpen, FolderPlus, GitBranch, Monitor, Plus, Search, Sparkles, UserMinus, UserPlus, Users, X } from "lucide-react";
import type { BotInfo, GroupInfo, GroupMemberStatus, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { useDialogFocus } from "../lib/dialog-focus";
import { GroupProjectsDialog, uniqueProjectPaths } from "./GroupProjectsDialog";

export { GroupProjectsDialog, resolveGroupProjectPaths } from "./GroupProjectsDialog";

const INPUT =
  "oc-field w-full rounded-lg px-2.5 py-1.5 text-xs text-fg";
const PRIMARY_BTN =
  "oc-button oc-button--primary oc-button--compact px-3.5 py-1.5";
const SECONDARY_BTN =
  "oc-button oc-button--compact px-3 py-1.5";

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
  initialProjectPath,
  projects,
  onAddProject,
  onClose,
  onCreate
}: {
  bots: BotInfo[];
  initialBotId?: string;
  initialProjectPath?: string;
  projects: ProjectInfo[];
  onAddProject?: (path: string, name?: string) => Promise<ProjectInfo>;
  onClose: () => void;
  onCreate: (input: {
    name: string;
    projectPath: string;
    projectPaths: string[];
    isolation: "local" | "worktree";
    memberIds: string[];
  }) => Promise<void>;
}) {
  const titleId = useId();
  const nameId = useId();
  const projectLabelId = useId();
  const [projectsPickerOpen, setProjectsPickerOpen] = useState(false);
  const panelRef = useDialogFocus({
    onClose: () => {
      if (!projectsPickerOpen) onClose();
    },
    initialFocus: "[name=groupName]"
  });
  const [name, setName] = useState("");
  const [isolation, setIsolation] = useState<"local" | "worktree">("local");
  const [projectPaths, setProjectPaths] = useState<string[]>(() => {
    const initial = initialProjectPath ?? projects[0]?.path ?? "";
    return initial ? [initial] : [];
  });
  const [memberIds, setMemberIds] = useState<string[]>(() => {
    const enabled = bots.filter((b) => b.enabled);
    if (initialBotId) enabled.sort((a, b) => Number(b.id === initialBotId) - Number(a.id === initialBotId));
    return enabled.slice(0, 3).map((b) => b.id);
  });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.path, p])), [projects]);
  const projectPath = projectPaths[0] ?? "";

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

  const removeProjectPath = (target: string) => {
    setProjectPaths((prev) => prev.filter((item) => item !== target));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = uniqueProjectPaths(projectPaths);
    if (!name.trim() || cleaned.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name: name.trim(), projectPath: cleaned[0]!, projectPaths: cleaned, isolation, memberIds });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <>
    <div className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center p-4" onClick={() => { if (!busy && !projectsPickerOpen) onClose(); }}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="oc-dialog-surface flex max-h-[min(660px,calc(100vh-48px))] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl">
        <form onSubmit={(e) => void submit(e)} className="flex min-h-0 flex-col">
          <header className="flex shrink-0 items-center gap-2 px-5 pt-4 pb-1">
            <Users size={16} className="text-fg-muted" />
            <h3 id={titleId} className="text-sm font-semibold text-fg">新建多 Bot 协作群聊</h3>
            <div className="flex-1" />
            <button
              type="button"
              aria-label="关闭"
              className="oc-button oc-button--icon oc-button--compact"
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
                    className="rounded-xl bg-subtle p-2.5 text-left transition-colors hover:bg-hover"
                  >
                    <div className="text-xs font-semibold text-fg">{preset.label}</div>
                    <div className="mt-0.5 text-[10.5px] leading-4 text-fg-faint">{preset.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label htmlFor={nameId} className="mb-1 block text-[11px] font-medium text-fg-muted">群聊名称</label>
                <input
                  className={INPUT}
                  id={nameId}
                  name="groupName"
                  required
                  maxLength={60}
                  placeholder="如：登录页重构攻坚群"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span id={projectLabelId} className="text-[11px] font-medium text-fg-muted">
                    关联项目{projectPaths.length > 0 ? `（已选 ${projectPaths.length} 个）` : ""}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setProjectsPickerOpen(true)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
                  >
                    <FolderPlus size={12} />
                    <span>{projectPaths.length > 0 ? "选择 / 添加项目" : "选择或上传项目"}</span>
                  </button>
                </div>

                {projectPaths.length === 0 ? (
                  <button
                    type="button"
                    aria-labelledby={projectLabelId}
                    disabled={busy}
                    onClick={() => setProjectsPickerOpen(true)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl border border-dashed border-line-strong/80 bg-subtle/40 px-3 py-2.5 text-left text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <span className="inline-flex items-center gap-2">
                      <FolderGit2 size={15} className="shrink-0 text-fg-faint" />
                      <span>点击选择已有项目，或上传新的本地项目（支持多选）</span>
                    </span>
                    <span className="shrink-0 rounded-md bg-active px-2 py-0.5 text-[11px] font-medium text-fg">
                      去选择
                    </span>
                  </button>
                ) : (
                  <div
                    role="group"
                    aria-labelledby={projectLabelId}
                    className="rounded-xl border border-line/80 bg-subtle/40 p-2"
                  >
                    <div className="flex flex-wrap gap-1.5">
                      {projectPaths.map((p, idx) => {
                        const label = projectMap.get(p)?.name || baseName(p) || p;
                        const isPrimary = idx === 0;
                        return (
                          <span
                            key={p}
                            title={p}
                            className={`inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-xs ${
                              isPrimary
                                ? "bg-accent/14 font-medium text-fg"
                                : "bg-active/80 text-fg-muted"
                            }`}
                          >
                            <FolderOpen size={12} className={`shrink-0 ${isPrimary ? "text-accent" : "text-fg-faint"}`} />
                            <span className="max-w-[180px] truncate">{label}</span>
                            {isPrimary && (
                              <span className="shrink-0 rounded-full bg-accent/18 px-1.5 text-[9.5px] font-medium text-accent">
                                主项目
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`移除关联项目 ${label}`}
                              onClick={() => removeProjectPath(p)}
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-fg-faint transition-colors hover:bg-hover hover:text-fg"
                            >
                              <X size={11} />
                            </button>
                          </span>
                        );
                      })}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setProjectsPickerOpen(true)}
                        className="inline-flex items-center gap-1 rounded-lg border border-dashed border-line-strong/80 px-2 py-1 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                      >
                        <Plus size={11} />
                        <span>管理 / 上传</span>
                      </button>
                    </div>
                    {projectPaths.length > 1 && (
                      <p className="mt-1.5 mb-0 px-0.5 text-[10.5px] text-fg-faint">
                        {isolation === "worktree"
                          ? `首项为主项目（独立 worktree 隔离），其余 ${projectPaths.length - 1} 个为附加关联项目`
                          : `首项为主项目（直连本地目录），其余 ${projectPaths.length - 1} 个为附加关联项目`}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div>
                <span className="mb-1.5 block text-[11px] font-medium text-fg-muted">执行位置</span>
                <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="群聊执行位置">
                  <button
                    type="button"
                    aria-pressed={isolation === "local"}
                    onClick={() => setIsolation("local")}
                    className={`flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                      isolation === "local"
                        ? "border-accent bg-accent/10 text-fg"
                        : "border-line/80 bg-subtle/40 text-fg-muted hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <Monitor size={14} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-fg">直连本地（默认）</span>
                      <span className="mt-0.5 block text-[10.5px] leading-4 text-fg-faint">
                        直接修改项目目录，Cursor / VS Code 实时可见
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={isolation === "worktree"}
                    onClick={() => setIsolation("worktree")}
                    className={`flex items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${
                      isolation === "worktree"
                        ? "border-accent bg-accent/10 text-fg"
                        : "border-line/80 bg-subtle/40 text-fg-muted hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <GitBranch size={14} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-fg">工作树隔离</span>
                      <span className="mt-0.5 block text-[10.5px] leading-4 text-fg-faint">
                        成员在独立 Git 分支执行，审阅后再应用
                      </span>
                    </span>
                  </button>
                </div>
              </div>
            </div>

            {/* 成员选择 */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-fg-muted">
                  选择进群 Bot（已选 {memberIds.length} 位）
                </span>
                <span className="inline-flex items-center gap-1 text-[10.5px] text-fg-faint">
                  {isolation === "worktree" ? (
                    <><GitBranch size={11} /> 成员在独立 worktree 执行</>
                  ) : (
                    <><Monitor size={11} /> 成员直连项目目录执行</>
                  )}
                </span>
              </div>

              {bots.length > 4 && (
                <label className="oc-field flex items-center gap-2 rounded-lg px-2.5 py-1.5">
                  <Search size={12} className="text-fg-faint" />
                  <input
                    aria-label="搜索 Bot 名称或职责"
                    className="oc-field-inner flex-1 text-xs text-fg"
                    placeholder="搜索 Bot 名称或职责…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
              )}

              <div className="grid max-h-[210px] grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                {bots.length === 0 && (
                  <div className="col-span-2 rounded-xl bg-subtle py-6 text-center text-xs text-fg-faint">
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
                      className={`flex items-start gap-2 rounded-xl p-2.5 text-left transition-colors ${
                        checked
                          ? "bg-accent/12 text-fg"
                          : "bg-subtle/45 text-fg-muted hover:bg-hover"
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

            {error && <div role="alert" className="rounded-lg bg-red-bg px-3 py-2 text-xs text-red">{error}</div>}
          </div>

          <footer className="flex shrink-0 items-center justify-end gap-2 px-5 pt-1 pb-4">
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
    </div>

    <GroupProjectsDialog
      open={projectsPickerOpen}
      mode="select"
      projects={projects}
      initialPaths={projectPaths}
      zIndexClass="z-[120]"
      onAddProject={onAddProject}
      onClose={() => setProjectsPickerOpen(false)}
      onConfirm={(nextPaths) => {
        setProjectPaths(nextPaths);
        setProjectsPickerOpen(false);
      }}
    />
    </>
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
  const titleId = useId();
  const panelRef = useDialogFocus({ onClose, initialFocus: "input" });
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
    <div className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center p-4" onClick={onClose}>
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="oc-dialog-surface flex max-h-[min(560px,calc(100vh-48px))] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl">
        <header className="flex shrink-0 items-center gap-2 px-4 pt-3.5 pb-1">
          <Users size={15} className="text-fg-muted" />
          <h3 id={titleId} className="text-sm font-semibold text-fg">群成员管理 · {group.name}</h3>
          <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-fg-muted">{group.memberIds.length}</span>
          <div className="flex-1" />
          <button
            type="button"
            aria-label="关闭"
            className="oc-button oc-button--icon oc-button--compact"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="px-4 py-2">
          <label className="oc-field flex items-center gap-2 rounded-lg px-2.5 py-1.5">
            <Search size={12} className="text-fg-faint" />
            <input
              aria-label="搜索 Bot 添加或移出"
              className="oc-field-inner flex-1 text-xs text-fg"
              placeholder="搜索 Bot 添加或移出…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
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
                className="flex items-center gap-2.5 rounded-xl bg-subtle/65 px-3 py-2"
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
                      ? "oc-button oc-button--compact oc-button--danger shrink-0 px-2.5 py-1 text-[11px]"
                      : "oc-button oc-button--compact oc-button--primary shrink-0 px-2.5 py-1 text-[11px]"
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
