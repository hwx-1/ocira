import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArchiveRestore, RefreshCw } from "lucide-react";
import type { ChatSessionInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription, TextInput } from "../primitives";

const PAGE_SIZE = 100;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 已归档会话：归档的任务与对话，可恢复或彻底删除 */
export function ArchivedSection() {
  const { lang } = useI18n();
  const { connected } = useSettings();
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const mutation = useRef(false);
  const sequence = useRef(0);
  const dateFormat = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
  const timeOf = (timestamp?: number | null) => timestamp ? dateFormat.format(timestamp) : "";
  const keyword = query.trim().toLowerCase();
  const matches = (...fields: Array<string | null | undefined>) => !keyword || fields.some((field) => field?.toLowerCase().includes(keyword));
  const matchingTasks = tasks.filter((task) => matches(task.title, task.prompt, task.workspacePath));
  const matchingSessions = sessions.filter((session) => matches(session.title, session.projectPath, session.botName));
  const hasMore = tasks.length >= limit || sessions.length >= limit;
  const empty = !connected ? t("archived.offline") : loading ? t("common.loading")
    : t(keyword ? (hasMore ? "archived.noLoadedMatches" : "archived.noMatches") : "archived.empty");

  const load = useCallback(async () => {
    if (!connected) return;
    const request = ++sequence.current;
    setLoading(true);
    try {
      const [archivedTasks, archivedSessions] = await Promise.all([
        daemonRpc.request<TaskSummary[]>("task.list", { archived: true, limit, includeGroupTasks: true }),
        daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { archived: true, limit })
      ]);
      if (sequence.current !== request) return;
      setTasks(archivedTasks);
      setSessions(archivedSessions);
    } catch (err) {
      if (sequence.current === request) setMessage({ tone: "err", text: errorText(err) });
    } finally {
      if (sequence.current === request) setLoading(false);
    }
  }, [connected, limit]);

  useEffect(() => {
    void load();
    if (!connected) { setLoading(false); setTasks([]); setSessions([]); }
    return () => { sequence.current++; };
  }, [connected, load]);

  // 侧栏 / 对话列表里归档或恢复后同步刷新
  useEffect(() => {
    const onChanged = () => void load();
    window.addEventListener("myagent:archived-changed", onChanged);
    return () => window.removeEventListener("myagent:archived-changed", onChanged);
  }, [load]);

  const run = async (key: string, method: string, params: Record<string, string>, status: "updated" | "deleted") => {
    if (!connected || mutation.current) return;
    mutation.current = true;
    setPending(key);
    setMessage(null);
    try {
      const result = await daemonRpc.request<Record<string, unknown>>(method, params);
      if (result[status] !== true) throw new Error(t("archived.unavailable"));
      setMessage({ tone: "ok", text: t(status === "deleted" ? "archived.deleted" : "archived.restored") });
      window.dispatchEvent(new CustomEvent("myagent:archived-changed"));
    } catch (err) {
      setMessage({ tone: "err", text: errorText(err) });
    } finally {
      mutation.current = false;
      setPending(null);
    }
  };

  return (
    <div>
      <SectionDescription desc={t("archived.desc")} />
      <SettingsTabs toolbar={
        <div className="mb-4 flex items-center gap-2">
          <TextInput type="search" aria-label={t("archived.search")} placeholder={t("archived.search")}
            value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
          <Button onClick={() => { setMessage(null); void load(); }} disabled={!connected || pending !== null} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        </div>
      } label={t("archived.title")}>
        <SettingsTab value="chats" label={t("archived.chats")}>
          <Card>
            {matchingSessions.length === 0 && <div className="text-xs text-fg-faint">{empty}</div>}
            {matchingSessions.map((session) => (
              <Row key={session.id} label={session.title}
                desc={[timeOf(session.archivedAt ?? session.updatedAt), session.botName, session.projectPath, t("archived.messageCount", { count: session.messageCount })].filter(Boolean).join(" · ")}>
                <Button disabled={!connected || pending !== null} busy={pending === `chat:${session.id}`}
                  onClick={() => void run(`chat:${session.id}`, "chat.restoreSession", { sessionId: session.id }, "updated")}>
                  <ArchiveRestore size={13} />
                  {t("archived.restore")}
                </Button>
                <DangerConfirm
                  label={t("common.delete")}
                  title={t("archived.confirmDelete")}
                  description={lang === "zh"
                    ? `确认永久删除已归档对话「${session.title}」？删除后无法恢复。`
                    : `Permanently delete archived chat "${session.title}"? This cannot be undone.`}
                  confirmLabel={t("archived.confirmDelete")}
                  disabled={!connected || pending !== null}
                  onConfirm={() => void run(`delete:${session.id}`, "chat.deleteSession", { sessionId: session.id }, "deleted")} />
              </Row>
            ))}
          </Card>
        </SettingsTab>
        <SettingsTab value="tasks" label={t("archived.tasks")}>
          <Card>
            {matchingTasks.length === 0 && <div className="text-xs text-fg-faint">{empty}</div>}
            {matchingTasks.map((task) => (
              <Row key={task.id} label={task.title || task.prompt}
                desc={[t(`botChat.status.${task.status}`), timeOf(task.archivedAt), task.workspacePath].filter(Boolean).join(" · ")}>
                <Button disabled={!connected || pending !== null} busy={pending === `task:${task.id}`}
                  onClick={() => void run(`task:${task.id}`, "task.unarchive", { taskId: task.id }, "updated")}>
                  <ArchiveRestore size={13} />
                  {t("archived.restore")}
                </Button>
              </Row>
            ))}
          </Card>
        </SettingsTab>
      </SettingsTabs>
      {message && <div role={message.tone === "err" ? "alert" : "status"}><Note tone={message.tone}>{message.text}</Note></div>}
      {hasMore && (
        <Button onClick={() => setLimit((n) => n + PAGE_SIZE)} disabled={!connected} busy={loading}>{t("archived.loadMore")}</Button>
      )}
    </div>
  );
}
