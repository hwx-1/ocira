import React, { useCallback, useEffect, useState } from "react";
import { ArchiveRestore, RefreshCw, Trash2 } from "lucide-react";
import type { ChatSessionInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { CLOUD_HISTORY_REFRESH_EVENT } from "../../../lib/cloud-history-client";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader } from "../primitives";

function timeOf(ts?: number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 已归档会话：归档的任务与对话，可恢复或彻底删除 */
export function ArchivedSection() {
  useI18n();
  const { connected } = useSettings();
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setMessage(null);
    try {
      const [archivedTasks, archivedSessions] = await Promise.all([
        daemonRpc.request<TaskSummary[]>("task.list", { archived: true, limit: 200 }),
        daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { archived: true, limit: 200 })
      ]);
      setTasks(archivedTasks);
      setSessions(archivedSessions);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void load();
  }, [load]);

  // 侧栏 / 对话列表里归档或恢复后同步刷新
  useEffect(() => {
    const onChanged = () => void load();
    window.addEventListener("myagent:archived-changed", onChanged);
    return () => window.removeEventListener("myagent:archived-changed", onChanged);
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
      window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
      window.dispatchEvent(new CustomEvent(CLOUD_HISTORY_REFRESH_EVENT));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <SectionHeader title={t("archived.title")} desc={t("archived.desc")} />

      <Card
        title={t("archived.tasks")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {tasks.length === 0 && <div className="text-xs text-fg-faint">{t("archived.empty")}</div>}
        {tasks.map((task) => (
          <Row key={task.id} label={task.prompt} desc={`${task.status} · ${timeOf(task.archivedAt)} · ${task.workspacePath}`}>
            <Button onClick={() => void run(() => daemonRpc.request("task.unarchive", { taskId: task.id }))}>
              <ArchiveRestore size={13} />
              {t("archived.restore")}
            </Button>
          </Row>
        ))}
      </Card>

      <Card title={t("archived.chats")}>
        {sessions.length === 0 && <div className="text-xs text-fg-faint">{t("archived.empty")}</div>}
        {sessions.map((session) => (
          <Row key={session.id} label={session.title} desc={`${session.messageCount} 条消息 · ${timeOf(session.updatedAt)}`}>
            <Button onClick={() => void run(() => daemonRpc.request("chat.restoreSession", { sessionId: session.id }))}>
              <ArchiveRestore size={13} />
              {t("archived.restore")}
            </Button>
            <Button
              variant="danger"
              onClick={() => void run(() => daemonRpc.request("chat.deleteSession", { sessionId: session.id }))}
            >
              <Trash2 size={13} />
              {t("common.delete")}
            </Button>
          </Row>
        ))}
        {message && <Note tone="err">{message}</Note>}
      </Card>
    </div>
  );
}
