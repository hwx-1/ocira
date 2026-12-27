import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ProjectInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription, Select, Switch, TextInput } from "../primitives";

interface WorktreeItem {
  worktreePath: string;
  branch: string | null;
  taskId: string | null;
  taskStatus: string | null;
  worktreeState: string | null;
  exists: boolean;
}

/** Worktrees：根目录 / 保留数量 / 自动清理 / 归档清理 + 立即清理 */
export function WorktreesSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const worktrees = daemon.settings.worktrees;
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [cwd, setCwd] = useState("");
  const [items, setItems] = useState<WorktreeItem[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [root, setRoot] = useState(worktrees.root);
  const [keep, setKeep] = useState(String(worktrees.keep));
  const rootValid = !root.trim() || /^(?:\/|[a-z]:[/\\]|\\\\)/iu.test(root.trim());
  const nextKeep = Number(keep);
  const keepValid = /^\d+$/u.test(keep) && Number.isInteger(nextKeep) && nextKeep >= 0 && nextKeep <= 200;
  const storageDirty = root.trim() !== worktrees.root || keep !== String(worktrees.keep);
  const requests = useRef({ projects: 0, list: 0 });
  const action = useRef(false);
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

  useEffect(() => setRoot(worktrees.root), [worktrees.root]);
  useEffect(() => setKeep(String(worktrees.keep)), [worktrees.keep]);

  const loadProjects = useCallback(async () => {
    if (!connected) return;
    const id = ++requests.current.projects;
    setLoadingProjects(true);
    try {
      const list = await daemonRpc.request<ProjectInfo[]>("project.list", {});
      if (requests.current.projects !== id) return;
      setProjects(list);
      setCwd((current) => list.some((project) => project.path === current) ? current : list[0]?.path ?? "");
    } catch (error) {
      if (requests.current.projects === id) setMessage({ tone: "err", text: errorText(error) });
    } finally {
      if (requests.current.projects === id) setLoadingProjects(false);
    }
  }, [connected]);

  useEffect(() => {
    if (!connected) {
      setProjects([]); setCwd(""); setItems([]);
      setLoadingProjects(false); setLoading(false);
    }
    void loadProjects();
    const stop = connected ? daemonRpc.onEvent((event) => {
      if (event.type === "project.added" || event.type === "project.removed") void loadProjects();
    }) : undefined;
    return () => { requests.current.projects++; stop?.(); };
  }, [connected, loadProjects]);

  const loadList = useCallback(async () => {
    if (!connected || !cwd) return;
    const id = ++requests.current.list;
    setLoading(true);
    try {
      const res = await daemonRpc.request<{ worktrees: WorktreeItem[] }>("worktree.list", { cwd });
      if (requests.current.list === id) setItems(res.worktrees);
    } catch (error) {
      if (requests.current.list === id) setMessage({ tone: "err", text: errorText(error) });
    } finally {
      if (requests.current.list === id) setLoading(false);
    }
  }, [connected, cwd]);

  useEffect(() => {
    setItems([]);
    setLoading(false);
    void loadList();
    return () => { requests.current.list++; };
  }, [loadList]);

  const save = async (patch: Partial<typeof worktrees>) => {
    if (!connected || action.current) return;
    action.current = true;
    setSaving(true);
    setMessage(null);
    try {
      await daemon.update({ worktrees: patch });
      setMessage({ tone: "ok", text: t("worktrees.settingsSaved") });
    } catch (error) {
      setMessage({ tone: "err", text: errorText(error) });
    } finally { action.current = false; setSaving(false); }
  };

  const prune = async () => {
    if (!connected || !cwd || !worktrees.keep || action.current || loading) return;
    action.current = true;
    setPruning(true);
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ removed: string[]; skipped: string[] }>("worktree.prune", { cwd });
      setMessage({ tone: "ok", text: t("worktrees.pruneResult", { removed: res.removed.length, skipped: res.skipped.length }) });
      await loadList();
    } catch (error) {
      setMessage({ tone: "err", text: errorText(error) });
    } finally { action.current = false; setPruning(false); }
  };

  return (
    <div>
      <SectionDescription desc={t("worktrees.desc")} />

      <Card title={t("worktrees.storage")}>
        <Row label={t("worktrees.root")} desc={t("worktrees.rootDesc")}>
          <TextInput
            className="w-[260px]"
            value={root}
            placeholder={t("worktrees.rootPlaceholder")}
            disabled={!connected || saving || pruning}
            onChange={(e) => setRoot(e.target.value)}
            aria-label={t("worktrees.root")} aria-invalid={!rootValid || undefined}
          />
        </Row>
        <Row label={t("worktrees.keep")} desc={t("worktrees.keepDesc")}>
          <TextInput
            className="w-[96px]"
            value={keep}
            disabled={!connected || saving || pruning}
            onChange={(e) => setKeep(e.target.value)}
            inputMode="numeric" aria-label={t("worktrees.keep")} aria-invalid={!keepValid || undefined}
          />
        </Row>
        {(!rootValid || !keepValid) && <Note tone="err">{t(!rootValid ? "worktrees.invalidRoot" : "worktrees.invalidKeep")}</Note>}
        <Row label={t("worktrees.autoCleanup")} desc={t("worktrees.autoCleanupDesc")}>
          <Switch
            checked={worktrees.autoCleanup}
            disabled={!connected || saving || pruning}
            label={t("worktrees.autoCleanup")}
            onChange={(autoCleanup) => void save({ autoCleanup })}
          />
        </Row>
        <Row label={t("worktrees.deleteOnArchive")} desc={t("worktrees.deleteOnArchiveDesc")}>
          <Switch
            checked={worktrees.deleteOnArchive}
            disabled={!connected || saving || pruning}
            label={t("worktrees.deleteOnArchive")}
            onChange={(deleteOnArchive) => void save({ deleteOnArchive })}
          />
        </Row>
      </Card>
      <div className="mb-6 -mt-3 flex justify-end">
        <Button variant="primary" disabled={!connected || !storageDirty || !rootValid || !keepValid || pruning}
          busy={saving} onClick={() => void save({ root: root.trim(), keep: nextKeep })}>{t("worktrees.save")}</Button>
      </div>

      <Card
        title={t("worktrees.current")}
        right={
          <div className="flex items-center gap-2">
            <Button onClick={() => { setMessage(null); void loadProjects(); if (cwd) void loadList(); }} disabled={!connected || pruning} busy={loading || loadingProjects}>
              <RefreshCw size={13} />
              {t("common.refresh")}
            </Button>
            <DangerConfirm
              key={cwd}
              label={t("worktrees.prune")}
              title={t("worktrees.prune")}
              description={t("worktrees.pruneSafety")}
              confirmLabel={t("worktrees.confirmPrune")}
              disabled={!connected || !cwd || !worktrees.keep || loading || pruning || saving || storageDirty}
              onConfirm={() => void prune()}
            />
          </div>
        }
      >
        <Row label={t("worktrees.project")}>
          <Select
            className="w-[206px]"
            value={cwd}
            disabled={!connected || projects.length === 0 || pruning}
            options={projects.map((project) => [project.path, project.name] as [string, string])}
            onChange={(path) => { setMessage(null); setCwd(path); }}
          />
        </Row>
        <Note>{t("worktrees.pruneSafety")}</Note>
        {items.length === 0 ? (
          <div className="mt-2 text-xs text-fg-faint">{t(loading || loadingProjects ? "common.loading" : !cwd ? "worktrees.noProject" : "worktrees.empty")}</div>
        ) : (
          <div className="mt-2 flex flex-col">
            {items.map((item) => (
              <div key={item.worktreePath} className="flex flex-wrap items-center gap-2 rounded-lg px-1.5 py-3 text-xs hover:bg-subtle">
                <span className="min-w-0 flex-1 truncate font-code text-[11.5px] text-fg" title={item.worktreePath}>
                  {item.branch ?? item.worktreePath}
                </span>
                <span className="shrink-0 text-[11px] text-fg-faint">
                  {[item.taskId ? `${item.taskId} · ${item.worktreeState ?? "—"}` : t("worktrees.orphan"),
                    !item.exists ? t("worktrees.missing") : ""].filter(Boolean).join(" · ")}
                </span>
              </div>
            ))}
          </div>
        )}
        {message && <div role={message.tone === "err" ? "alert" : "status"}><Note tone={message.tone}>{message.text}</Note></div>}
      </Card>
    </div>
  );
}
