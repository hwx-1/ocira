import React, { useCallback, useEffect, useState } from "react";
import { ArchiveRestore, RefreshCw, Trash2 } from "lucide-react";
import type { ChatSessionInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, TextInput } from "../primitives";

const PAGE_SIZE = 100;

/** 已归档会话：归档的任务与对话，可恢复或彻底删除 */
export function ArchivedSection() {
  const { lang } = useI18n();
  const { connected } = useSettings();
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [message, setMessage] = useState<string | null>(null);
  const dateFormat = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
  const timeOf = (timestamp?: number | null) => timestamp ? dateFormat.format(timestamp) : "";
  const keyword = query.trim().toLowerCase();
  const matches = (...fields: Array<string | null | undefined>) => !keyword || fields.some((field) => field?.toLowerCase().includes(keyword));
  const matchingTasks = tasks.filter((task) => matches(task.title, task.prompt, task.workspacePath));
  const matchingSessions = sessions.filter((session) => matches(session.title, session.projectPath, session.botName));
  const empty = loading ? t("common.loading") : t(keyword ? "archived.noMatches" : "archived.empty");

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setMessage(null);
    try {
      const [archivedTasks, archivedSessions] = await Promise.all([
        daemonRpc.request<TaskSummary[]>("task.list", { archived: true, limit }),
        daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { archived: true, limit })
      ]);
      setTasks(archivedTasks);
      setSessions(archivedSessions);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected, limit]);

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
      window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <SectionHeader title={t("archived.title")} desc={t("archived.desc")} />
      <TextInput type="search" className="mb-4" aria-label={t("archived.search")} placeholder={t("archived.search")}
        value={query} onChange={(event) => setQuery(event.currentTarget.value)} />

      <Card
        title={t("archived.tasks")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {matchingTasks.length === 0 && <div className="text-xs text-fg-faint">{empty}</div>}
        {matchingTasks.map((task) => (
          <Row key={task.id} label={task.title || task.prompt}
            desc={[t(`botChat.status.${task.status}`), timeOf(task.archivedAt), task.workspacePath].filter(Boolean).join(" · ")}>
            <Button onClick={() => void run(() => daemonRpc.request("task.unarchive", { taskId: task.id }))}>
              <ArchiveRestore size={13} />
              {t("archived.restore")}
            </Button>
          </Row>
        ))}
      </Card>

      <Card title={t("archived.chats")}>
        {matchingSessions.length === 0 && <div className="text-xs text-fg-faint">{empty}</div>}
        {matchingSessions.map((session) => (
          <Row key={session.id} label={session.title}
            desc={[timeOf(session.archivedAt ?? session.updatedAt), session.botName, session.projectPath, t("archived.messageCount", { count: session.messageCount })].filter(Boolean).join(" · ")}>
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
      {(tasks.length >= limit || sessions.length >= limit) && (
        <Button onClick={() => setLimit(limit + PAGE_SIZE)} disabled={!connected} busy={loading}>{t("archived.loadMore")}</Button>
      )}
    </div>
  );
}
