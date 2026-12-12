import React, { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import type { ChatSessionInfo, EngineSettingsOverrides, ProjectInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { MigrationPanel } from "../../MigrationWizard";
import { LocalAppsImportPanel } from "../../LocalAppsImportPanel";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader } from "../primitives";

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

/** 导入：按 App 扫描并导入 Codex / Claude Code / Trae / Cursor 的 Skills、会话与项目 + 设置文件导出导入 */
export function ImportSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"export" | "import" | "manifest" | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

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

      <Card title="本机 AI 编辑器与模型导入">
        <LocalAppsImportPanel connected={connected} />
      </Card>

      <Card title={t("import.external")}>
        <MigrationPanel connected={connected} compact />
      </Card>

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
    </div>
  );
}
