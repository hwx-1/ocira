import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import type { ProjectInfo } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Select, Switch, TextInput } from "../primitives";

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
  const [busy, setBusy] = useState<"list" | "prune" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [root, setRoot] = useState(worktrees.root);
  const [keep, setKeep] = useState(String(worktrees.keep));

  useEffect(() => setRoot(worktrees.root), [worktrees.root]);
  useEffect(() => setKeep(String(worktrees.keep)), [worktrees.keep]);

  useEffect(() => {
    if (!connected) return;
    void daemonRpc
      .request<ProjectInfo[]>("project.list", {})
      .then((list) => {
        setProjects(list);
        if (list[0]) setCwd(list[0].path);
      })
      .catch(() => undefined);
  }, [connected]);

  const loadList = useCallback(async () => {
    if (!connected || !cwd) return;
    setBusy("list");
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ worktrees: WorktreeItem[] }>("worktree.list", { cwd });
      setItems(res.worktrees);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [connected, cwd]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const prune = async () => {
    if (!cwd) return;
    setBusy("prune");
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ removed: string[]; skipped: string[] }>("worktree.prune", { cwd });
      setMessage(t("worktrees.pruneResult", { removed: res.removed.length, skipped: res.skipped.length }));
      await loadList();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <SectionHeader title={t("worktrees.title")} desc={t("worktrees.desc")} />

      <Card title={t("worktrees.storage")}>
        <Row label={t("worktrees.root")} desc={t("worktrees.rootDesc")}>
          <TextInput
            className="w-[260px]"
            value={root}
            placeholder="<git 公共目录>/myagent-worktrees"
            disabled={!connected}
            onChange={(e) => setRoot(e.target.value)}
            onBlur={() => {
              if (root.trim() !== worktrees.root) void daemon.update({ worktrees: { root: root.trim() } });
            }}
          />
        </Row>
        <Row label={t("worktrees.keep")} desc={t("worktrees.keepDesc")}>
          <TextInput
            className="w-[96px]"
            value={keep}
            disabled={!connected}
            onChange={(e) => setKeep(e.target.value)}
            onBlur={() => {
              const next = Math.min(Math.max(Number(keep) || 0, 0), 200);
              setKeep(String(next));
              if (next !== worktrees.keep) void daemon.update({ worktrees: { keep: next } });
            }}
          />
        </Row>
        <Row label={t("worktrees.autoCleanup")} desc={t("worktrees.autoCleanupDesc")}>
          <Switch
            checked={worktrees.autoCleanup}
            disabled={!connected}
            onChange={(autoCleanup) => void daemon.update({ worktrees: { autoCleanup } })}
          />
        </Row>
        <Row label={t("worktrees.deleteOnArchive")} desc={t("worktrees.deleteOnArchiveDesc")}>
          <Switch
            checked={worktrees.deleteOnArchive}
            disabled={!connected}
            onChange={(deleteOnArchive) => void daemon.update({ worktrees: { deleteOnArchive } })}
          />
        </Row>
      </Card>

      <Card
        title={t("worktrees.current")}
        right={
          <div className="flex items-center gap-2">
            <Button onClick={() => void loadList()} disabled={!connected || !cwd} busy={busy === "list"}>
              <RefreshCw size={13} />
              {t("common.refresh")}
            </Button>
            <Button variant="danger" onClick={() => void prune()} disabled={!connected || !cwd} busy={busy === "prune"}>
              <Trash2 size={13} />
              {t("worktrees.prune")}
            </Button>
          </div>
        }
      >
        <Row label={t("worktrees.project")}>
          <Select
            className="w-[320px]"
            value={cwd}
            disabled={!connected || projects.length === 0}
            options={projects.map((project) => [project.path, project.name] as [string, string])}
            onChange={setCwd}
          />
        </Row>
        {items.length === 0 ? (
          <div className="mt-2 text-xs text-fg-faint">{t("worktrees.empty")}</div>
        ) : (
          <div className="mt-2 flex flex-col gap-1.5">
            {items.map((item) => (
              <div key={item.worktreePath} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate font-code text-[11.5px] text-fg" title={item.worktreePath}>
                  {item.branch ?? item.worktreePath}
                </span>
                <span className="shrink-0 text-[11px] text-fg-faint">
                  {item.taskId ? `${item.taskId} · ${item.worktreeState ?? "—"}` : t("worktrees.orphan")}
                </span>
              </div>
            ))}
          </div>
        )}
        {message && <Note>{message}</Note>}
      </Card>
    </div>
  );
}
