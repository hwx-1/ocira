import React, { useCallback, useEffect, useRef, useState } from "react";
import { Download, RefreshCw, Upload } from "lucide-react";
import type { ChatSessionInfo, EngineSettingsOverrides, ProjectInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader } from "../primitives";

interface ExternalSession {
  tool: string;
  id: string;
  title: string;
  projectPath: string | null;
  messageCount: number;
  updatedAt: number;
  imported: boolean;
}

interface ExternalToolScan {
  tool: string;
  available: boolean;
  detail: string;
  sessions: ExternalSession[];
}

/** 触发浏览器下载（设置页导出的 JSON 落到用户下载目录） */
function downloadJson(name: string, data: unknown) {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function timeOf(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 导入：导出 / 导入 settings.json、导出项目与会话清单、导入 Claude Code / Cursor 会话历史 */
export function ImportSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"export" | "import" | "manifest" | "scan" | string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [external, setExternal] = useState<ExternalToolScan[] | null>(null);

  const scanExternal = useCallback(async () => {
    if (!connected) return;
    setBusy("scan");
    try {
      const res = await daemonRpc.request<{ tools: ExternalToolScan[] }>("history.scan", {});
      setExternal(res.tools ?? []);
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }, [connected]);

  useEffect(() => {
    void scanExternal();
  }, [scanExternal]);

  const importExternal = async (tool: string, id: string) => {
    setBusy(`${tool}:${id}`);
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ sessionId: string; imported: boolean; messageCount: number; title: string }>(
        "history.import",
        { tool, id }
      );
      setMessage({
        tone: "ok",
        text: res.imported
          ? t("import.externalDone", { count: res.messageCount, title: res.title })
          : t("import.externalImported")
      });
      await scanExternal();
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const exportSettings = async () => {
    setBusy("export");
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ path: string; content: string; overrides: EngineSettingsOverrides }>(
        "settings.export",
        {}
      );
      downloadJson("myagent-settings.json", res.overrides);
      setMessage({ tone: "ok", text: res.path });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const importSettings = async (file: File) => {
    setBusy("import");
    setMessage(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error(t("import.invalidFile"));
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("import.invalidFile"));
      // 覆盖式导入：先清空 overrides 再写入，非法值由引擎 schema 拦截（不会落盘）
      await daemon.reset();
      await daemon.update(parsed);
      setMessage({ tone: "ok", text: t("import.imported", { count: Object.keys(parsed as object).length }) });
    } catch (err) {
      setMessage({ tone: "err", text: t("import.importFailed", { message: err instanceof Error ? err.message : String(err) }) });
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const exportManifest = async () => {
    setBusy("manifest");
    setMessage(null);
    try {
      const [projects, tasks, sessions] = await Promise.all([
        daemonRpc.request<ProjectInfo[]>("project.list", {}),
        daemonRpc.request<TaskSummary[]>("task.list", { limit: 500 }),
        daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { limit: 500 })
      ]);
      downloadJson("myagent-manifest.json", {
        exportedAt: new Date().toISOString(),
        projects,
        tasks: tasks.map((task) => ({
          id: task.id,
          prompt: task.prompt,
          workspacePath: task.workspacePath,
          status: task.status,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt
        })),
        chatSessions: sessions
      });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <SectionHeader title={t("import.title")} desc={t("import.desc")} />

      <Card title={t("import.settings")}>
        <Row label={t("import.settings")} desc={t("import.settingsDesc")}>
          <Button onClick={() => void exportSettings()} disabled={!connected} busy={busy === "export"}>
            <Download size={13} />
            {t("import.export")}
          </Button>
          <Button onClick={() => fileRef.current?.click()} disabled={!connected} busy={busy === "import"}>
            <Upload size={13} />
            {t("import.import")}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void importSettings(file);
            }}
          />
        </Row>
        <Row label={t("import.configPath")}>
          <span className="font-code text-[11.5px] text-fg-muted">{daemon.path || "—"}</span>
        </Row>
        {message && <Note tone={message.tone}>{message.text}</Note>}
      </Card>

      <Card title={t("import.manifest")}>
        <Row label={t("import.manifest")} desc={t("import.manifestDesc")}>
          <Button onClick={() => void exportManifest()} disabled={!connected} busy={busy === "manifest"}>
            <Download size={13} />
            {t("import.exportManifest")}
          </Button>
        </Row>
      </Card>

      <Card
        title={t("import.external")}
        right={
          <Button onClick={() => void scanExternal()} disabled={!connected} busy={busy === "scan"}>
            <RefreshCw size={13} />
            {t("import.externalScan")}
          </Button>
        }
      >
        <Note>{t("import.externalDesc")}</Note>
        {(external ?? []).map((tool) => (
          <div key={tool.tool} className="mt-3">
            <div className="text-[12.5px] font-medium text-fg">{tool.tool === "cursor" ? "Cursor" : "Claude Code"}</div>
            {!tool.available && <Note tone="warn">{tool.detail}</Note>}
            {tool.available && tool.sessions.length === 0 && (
              <Note>{t("import.externalEmpty")}</Note>
            )}
            {tool.available &&
              tool.sessions.slice(0, 20).map((session) => (
                <Row
                  key={session.id}
                  label={session.title}
                  desc={`${timeOf(session.updatedAt)} · ${t("import.externalMessages", { count: session.messageCount })}${
                    session.projectPath ? ` · ${session.projectPath}` : ""
                  }`}
                >
                  {session.imported ? (
                    <span className="text-xs text-green">{t("import.externalImported")}</span>
                  ) : (
                    <Button
                      onClick={() => void importExternal(session.tool, session.id)}
                      disabled={!connected}
                      busy={busy === `${session.tool}:${session.id}`}
                    >
                      <Download size={13} />
                      {t("import.externalImport")}
                    </Button>
                  )}
                </Row>
              ))}
          </div>
        ))}
      </Card>
    </div>
  );
}
