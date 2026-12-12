import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Download,
  FolderGit2,
  Loader2,
  MessageSquare,
  RefreshCw,
  Sparkles,
  X
} from "lucide-react";
import type {
  ExternalAppId,
  ExternalAppScan,
  MigrationImportItem,
  MigrationImportResult,
  MigrationScanResult
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";

export const MIGRATION_PROMPTED_KEY = "myagent.desktop.migrationPrompted";

interface AppSelection {
  skills: Set<string>;
  sessions: Set<string>;
  projects: Set<string>;
}

type SelectionMap = Record<ExternalAppId, AppSelection>;

function emptySelection(): SelectionMap {
  return {
    codex: { skills: new Set(), sessions: new Set(), projects: new Set() },
    "claude-code": { skills: new Set(), sessions: new Set(), projects: new Set() },
    trae: { skills: new Set(), sessions: new Set(), projects: new Set() },
    cursor: { skills: new Set(), sessions: new Set(), projects: new Set() },
    agents: { skills: new Set(), sessions: new Set(), projects: new Set() }
  };
}

function buildInitialSelection(apps: ExternalAppScan[]): SelectionMap {
  const next = emptySelection();
  for (const app of apps) {
    if (!app.detected) continue;
    for (const s of app.skills) if (!s.imported) next[app.app].skills.add(s.id);
    for (const c of app.sessions) if (!c.imported) next[app.app].sessions.add(c.id);
    for (const p of app.projects) if (!p.imported) next[app.app].projects.add(p.path);
  }
  return next;
}

function formatTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function countUnimported(scan: MigrationScanResult | null): number {
  if (!scan) return 0;
  let total = 0;
  for (const app of scan.apps) {
    if (!app.detected) continue;
    total += app.skills.filter((s) => !s.imported).length;
    total += app.sessions.filter((c) => !c.imported).length;
    total += app.projects.filter((p) => !p.imported).length;
  }
  return total;
}

interface MigrationPanelProps {
  connected: boolean;
  initialScan?: MigrationScanResult | null;
  onImported?: (result: MigrationImportResult) => void;
  onClose?: () => void;
  compact?: boolean;
}

/** 分 App 展示并选择导入 Skills、会话与项目（用于首次登录弹窗与设置页「导入」） */
export function MigrationPanel({ connected, initialScan = null, onImported, onClose, compact = false }: MigrationPanelProps) {
  const [scan, setScan] = useState<MigrationScanResult | null>(initialScan);
  const [scanning, setScanning] = useState(!initialScan);
  const [importing, setImporting] = useState(false);
  const [activeApp, setActiveApp] = useState<ExternalAppId>("codex");
  const [selection, setSelection] = useState<SelectionMap>(() =>
    initialScan ? buildInitialSelection(initialScan.apps) : emptySelection()
  );
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const runScan = useCallback(async () => {
    if (!connected) return;
    setScanning(true);
    setNotice(null);
    try {
      const res = await daemonRpc.request<MigrationScanResult>("migration.scan", {});
      setScan(res);
      setSelection(buildInitialSelection(res.apps));
      const firstDetected = res.apps.find((a) => a.detected && (a.skills.length > 0 || a.sessions.length > 0 || a.projects.length > 0));
      if (firstDetected) setActiveApp(firstDetected.app);
    } catch (err) {
      setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setScanning(false);
    }
  }, [connected]);

  useEffect(() => {
    if (initialScan) {
      const firstDetected = initialScan.apps.find(
        (a) => a.detected && (a.skills.length > 0 || a.sessions.length > 0 || a.projects.length > 0)
      );
      if (firstDetected) setActiveApp(firstDetected.app);
      return;
    }
    void runScan();
  }, [initialScan, runScan]);

  const detectedApps = useMemo(
    () => (scan?.apps ?? []).filter((a) => a.detected && (a.skills.length > 0 || a.sessions.length > 0 || a.projects.length > 0)),
    [scan]
  );

  const currentApp = useMemo(
    () => detectedApps.find((a) => a.app === activeApp) ?? detectedApps[0] ?? null,
    [detectedApps, activeApp]
  );

  const totals = useMemo(() => {
    let skills = 0;
    let sessions = 0;
    let projects = 0;
    for (const app of detectedApps) {
      const sel = selection[app.app];
      skills += sel.skills.size;
      sessions += sel.sessions.size;
      projects += sel.projects.size;
    }
    return { skills, sessions, projects, total: skills + sessions + projects };
  }, [detectedApps, selection]);

  const toggleAppAll = (app: ExternalAppScan, checked: boolean) => {
    setSelection((prev) => {
      const next = { ...prev };
      next[app.app] = {
        skills: new Set(checked ? app.skills.filter((s) => !s.imported).map((s) => s.id) : []),
        sessions: new Set(checked ? app.sessions.filter((c) => !c.imported).map((c) => c.id) : []),
        projects: new Set(checked ? app.projects.filter((p) => !p.imported).map((p) => p.path) : [])
      };
      return next;
    });
  };

  const toggleItem = (appId: ExternalAppId, kind: "skills" | "sessions" | "projects", key: string) => {
    setSelection((prev) => {
      const nextSet = new Set(prev[appId][kind]);
      if (nextSet.has(key)) nextSet.delete(key);
      else nextSet.add(key);
      return { ...prev, [appId]: { ...prev[appId], [kind]: nextSet } };
    });
  };

  const toggleSectionAll = (app: ExternalAppScan, kind: "skills" | "sessions" | "projects") => {
    const candidates =
      kind === "skills"
        ? app.skills.filter((s) => !s.imported).map((s) => s.id)
        : kind === "sessions"
          ? app.sessions.filter((c) => !c.imported).map((c) => c.id)
          : app.projects.filter((p) => !p.imported).map((p) => p.path);
    const currentSet = selection[app.app][kind];
    const allSelected = candidates.length > 0 && candidates.every((id) => currentSet.has(id));
    setSelection((prev) => ({
      ...prev,
      [app.app]: {
        ...prev[app.app],
        [kind]: new Set(allSelected ? [] : candidates)
      }
    }));
  };

  const executeImport = async (onlyApp?: ExternalAppId) => {
    setImporting(true);
    setNotice(null);
    try {
      const items: MigrationImportItem[] = [];
      for (const app of detectedApps) {
        if (onlyApp && app.app !== onlyApp) continue;
        const sel = selection[app.app];
        if (sel.skills.size === 0 && sel.sessions.size === 0 && sel.projects.size === 0) continue;
        items.push({
          app: app.app,
          skillIds: [...sel.skills],
          sessionIds: [...sel.sessions],
          projectPaths: [...sel.projects]
        });
      }
      if (items.length === 0) return;
      const res = await daemonRpc.request<MigrationImportResult>("migration.import", { items });
      const parts: string[] = [];
      if (res.importedSkills > 0) parts.push(`${res.importedSkills} 个 Skill`);
      if (res.importedSessions > 0) parts.push(`${res.importedSessions} 个会话`);
      if (res.importedProjects > 0) parts.push(`${res.importedProjects} 个项目`);
      const summary = parts.length > 0 ? `已成功导入 ${parts.join("、")}` : "所选项均已导入过，无需重复导入";
      setNotice({
        tone: res.errors.length > 0 ? "err" : "ok",
        text: res.errors.length > 0 ? `${summary}（部分失败：${res.errors[0]}）` : summary
      });
      onImported?.(res);
      await runScan();
    } catch (err) {
      setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setImporting(false);
    }
  };

  if (scanning && !scan) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-fg-muted">
        <Loader2 size={15} className="animate-spin" />
        正在扫描 Codex、Claude Code、Trae、Cursor 的 Skills、会话与项目…
      </div>
    );
  }

  if (detectedApps.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
        <div className="text-xs text-fg-muted">未在当前设备扫描到可导入的外部应用数据（Codex / Claude Code / Trae / Cursor）。</div>
        <button
          type="button"
          onClick={() => void runScan()}
          disabled={!connected || scanning}
          className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
        >
          <RefreshCw size={12} className={scanning ? "animate-spin" : ""} />
          重新扫描
        </button>
      </div>
    );
  }

  const currentSel = currentApp ? selection[currentApp.app] : null;
  const currentAppUnimportedCount = currentApp
    ? currentApp.skills.filter((s) => !s.imported).length +
      currentApp.sessions.filter((c) => !c.imported).length +
      currentApp.projects.filter((p) => !p.imported).length
    : 0;
  const currentAppSelectedCount = currentSel
    ? currentSel.skills.size + currentSel.sessions.size + currentSel.projects.size
    : 0;

  return (
    <div className="flex min-h-0 flex-col">
      {/* 顶部按 App 分组切换栏 */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          {detectedApps.map((app) => {
            const sel = selection[app.app];
            const selectedCount = sel.skills.size + sel.sessions.size + sel.projects.size;
            const pendingCount =
              app.skills.filter((s) => !s.imported).length +
              app.sessions.filter((c) => !c.imported).length +
              app.projects.filter((p) => !p.imported).length;
            const isActive = currentApp?.app === app.app;
            return (
              <div
                key={app.app}
                onClick={() => setActiveApp(app.app)}
                className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                  isActive
                    ? "border-accent bg-active font-medium text-fg"
                    : "border-line bg-surface text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <input
                  type="checkbox"
                  checked={pendingCount > 0 && selectedCount === pendingCount}
                  disabled={pendingCount === 0}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => toggleAppAll(app, e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                  aria-label={`选择 ${app.name} 全部`}
                />
                <span>{app.name}</span>
                <span className="rounded-full bg-subtle px-1.5 py-0.5 text-[10px] text-fg-faint tabular-nums">
                  {selectedCount}/{pendingCount}
                </span>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => void runScan()}
          disabled={!connected || scanning}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={12} className={scanning ? "animate-spin" : ""} />
          重新扫描
        </button>
      </div>

      {/* 当前选中 App 的明细（Skills / 对话列表 / 项目） */}
      {currentApp && currentSel && (
        <div className={`min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 ${compact ? "max-h-[460px]" : "max-h-[52vh]"}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-subtle px-3 py-2">
            <div>
              <div className="text-xs font-semibold text-fg">{currentApp.name}</div>
              <div className="text-[11px] text-fg-faint">{currentApp.detail}</div>
            </div>
            <div className="flex items-center gap-2">
              {currentAppUnimportedCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleAppAll(currentApp, currentAppSelectedCount < currentAppUnimportedCount)}
                  className="text-[11.5px] text-fg-muted underline-offset-2 hover:text-fg hover:underline"
                >
                  {currentAppSelectedCount < currentAppUnimportedCount ? "全选此应用" : "取消全选"}
                </button>
              )}
              {currentAppSelectedCount > 0 && (
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void executeImport(currentApp.app)}
                  className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-fg hover:bg-hover disabled:opacity-50"
                >
                  <Download size={12} />
                  仅导入 {currentApp.name}（{currentAppSelectedCount}）
                </button>
              )}
            </div>
          </div>

          {/* 1. Skills */}
          {currentApp.skills.length > 0 && (
            <div className="rounded-xl border border-line bg-surface">
              <div className="flex items-center justify-between border-b border-line px-3 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                  <Sparkles size={13} className="text-fg-muted" />
                  {currentApp.name} 下的 Skills（{currentApp.skills.length}）
                </div>
                <button
                  type="button"
                  onClick={() => toggleSectionAll(currentApp, "skills")}
                  className="text-[11px] text-fg-faint hover:text-fg"
                >
                  全选 / 取消
                </button>
              </div>
              <div className="max-h-[190px] divide-y divide-line overflow-y-auto">
                {currentApp.skills.map((skill) => {
                  const checked = currentSel.skills.has(skill.id);
                  return (
                    <label
                      key={skill.id}
                      className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-xs hover:bg-hover/60"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
                        checked={skill.imported || checked}
                        disabled={skill.imported}
                        onChange={() => toggleItem(currentApp.app, "skills", skill.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{skill.name}</span>
                          {skill.imported && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-green-bg px-1.5 py-0.5 text-[10px] text-green">
                              <Check size={10} /> 已导入
                            </span>
                          )}
                        </div>
                        {skill.description && (
                          <div className="mt-0.5 line-clamp-1 text-[11px] text-fg-faint">{skill.description}</div>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* 2. 对话列表 */}
          {currentApp.sessions.length > 0 && (
            <div className="rounded-xl border border-line bg-surface">
              <div className="flex items-center justify-between border-b border-line px-3 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                  <MessageSquare size={13} className="text-fg-muted" />
                  {currentApp.name} 下的对话列表（{currentApp.sessions.length}）
                </div>
                <button
                  type="button"
                  onClick={() => toggleSectionAll(currentApp, "sessions")}
                  className="text-[11px] text-fg-faint hover:text-fg"
                >
                  全选 / 取消
                </button>
              </div>
              <div className="max-h-[220px] divide-y divide-line overflow-y-auto">
                {currentApp.sessions.map((session) => {
                  const checked = currentSel.sessions.has(session.id);
                  return (
                    <label
                      key={session.id}
                      className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-xs hover:bg-hover/60"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
                        checked={session.imported || checked}
                        disabled={session.imported}
                        onChange={() => toggleItem(currentApp.app, "sessions", session.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{session.title}</span>
                          {session.imported && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-green-bg px-1.5 py-0.5 text-[10px] text-green">
                              <Check size={10} /> 已导入
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-fg-faint">
                          {session.messageCount} 条消息
                          {session.updatedAt ? ` · ${formatTime(session.updatedAt)}` : ""}
                          {session.projectPath ? ` · ${session.projectPath}` : ""}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* 3. 项目列表 */}
          {currentApp.projects.length > 0 && (
            <div className="rounded-xl border border-line bg-surface">
              <div className="flex items-center justify-between border-b border-line px-3 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                  <FolderGit2 size={13} className="text-fg-muted" />
                  {currentApp.name} 下的项目（{currentApp.projects.length}）
                </div>
                <button
                  type="button"
                  onClick={() => toggleSectionAll(currentApp, "projects")}
                  className="text-[11px] text-fg-faint hover:text-fg"
                >
                  全选 / 取消
                </button>
              </div>
              <div className="max-h-[170px] divide-y divide-line overflow-y-auto">
                {currentApp.projects.map((project) => {
                  const checked = currentSel.projects.has(project.path);
                  return (
                    <label
                      key={project.path}
                      className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-xs hover:bg-hover/60"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
                        checked={project.imported || checked}
                        disabled={project.imported}
                        onChange={() => toggleItem(currentApp.app, "projects", project.path)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{project.name}</span>
                          {project.imported && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-green-bg px-1.5 py-0.5 text-[10px] text-green">
                              <Check size={10} /> 已导入
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-code text-[10.5px] text-fg-faint">{project.path}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {notice && (
        <div className={`mt-3 text-xs ${notice.tone === "ok" ? "text-green" : "text-red"}`}>
          {notice.text}
        </div>
      )}

      {/* 底部汇总与一键导入栏 */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <div className="text-xs text-fg-muted">
          {totals.total > 0
            ? `已选择 ${totals.skills} 个 Skill · ${totals.sessions} 个会话 · ${totals.projects} 个项目`
            : "暂无待导入的勾选项"}
        </div>
        <div className="flex items-center gap-2">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-xs font-medium text-fg-muted hover:bg-hover hover:text-fg"
            >
              稍后再说
            </button>
          )}
          <button
            type="button"
            disabled={!connected || importing || totals.total === 0}
            onClick={() => void executeImport()}
            className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-xs font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
          >
            {importing ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
            导入所选项（{totals.total}）
          </button>
        </div>
      </div>
    </div>
  );
}

/** 首次登录桌面端自动弹出的外部应用扫描与导入向导 */
export function MigrationModal({
  open,
  connected,
  initialScan,
  onClose,
  onImported
}: {
  open: boolean;
  connected: boolean;
  initialScan: MigrationScanResult | null;
  onClose: () => void;
  onImported?: (result: MigrationImportResult) => void;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[86vh] w-full max-w-[780px] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="m-0 text-base font-semibold text-fg">发现已安装的 AI 工具与历史数据</h2>
            <p className="m-0 mt-1 text-xs text-fg-muted">
              已按应用扫描到 Skills、历史对话与项目目录。勾选需要迁移的应用或条目，一键导入到当前工作台。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1 text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <MigrationPanel
            connected={connected}
            initialScan={initialScan}
            onImported={onImported}
            onClose={onClose}
          />
        </div>
      </div>
    </div>
  );
}
