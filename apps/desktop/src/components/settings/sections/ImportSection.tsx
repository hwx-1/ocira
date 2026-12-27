import React, { useRef, useState } from "react";
import { Archive, Download, Upload } from "lucide-react";
import type { ChatSessionInfo, EngineSettingsOverrides, ProjectInfo, TaskSummary } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { MigrationPanel } from "../../MigrationWizard";
import { LocalAppsImportPanel } from "../../LocalAppsImportPanel";
import { useSettings } from "../context";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { Button, Card, Note, Row, SectionDescription } from "../primitives";

/** 触发浏览器下载（设置页导出的 JSON 落到用户下载目录） */
function downloadJson(name: string, data: unknown) {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Validate before staging. The daemon is still the authority for field values. */
export function parseSettingsPreview(text: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new Error(t("import.invalidFile")); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("import.invalidFile"));
  return parsed as Record<string, unknown>;
}

export function buildSettingsManifest(projects: ProjectInfo[], tasks: TaskSummary[], sessions: ChatSessionInfo[]) {
  return {
    exportedAt: new Date().toISOString(),
    limitPerList: 500,
    projects: projects.map(({ name, path }) => ({ name, path })),
    // Both title fields can be derived from a user's first message; omit them.
    tasks: tasks.map(({ id, workspacePath, status, createdAt, updatedAt }) => ({ id, workspacePath, status, createdAt, updatedAt })),
    chatSessions: sessions.map(({ id, botId, projectPath, createdAt, updatedAt, messageCount }) =>
      ({ id, botId, projectPath, createdAt, updatedAt, messageCount }))
  };
}

/** 编辑器迁移、本机运行时连接和 Ocira 自身备份保持独立。 */
export function ImportSection() {
  useI18n();
  const { daemon, connected, onOpenProjectArchive, onMigrationChanged, onOpenMigratedProject } = useSettings();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"export" | "read" | "import" | "manifest" | null>(null);
  const locked = useRef(false);
  const [preview, setPreview] = useState<{ filename: string; patch: Record<string, unknown> } | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const exportSettings = async () => {
    if (!connected || locked.current) return;
    locked.current = true;
    setBusy("export");
    setMessage(null);
    try {
      const res = await daemonRpc.request<{ path: string; content: string; overrides: EngineSettingsOverrides }>(
        "settings.export",
        {}
      );
      downloadJson("myagent-settings.json", res.overrides);
      setMessage({ tone: "ok", text: t("import.settingsExported") });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      locked.current = false;
      setBusy(null);
    }
  };

  const previewSettings = async (file: File) => {
    if (locked.current) return;
    locked.current = true;
    setBusy("read");
    setMessage(null);
    setPreview(null);
    setReviewed(false);
    try {
      if (file.size > 1024 * 1024) throw new Error(t("import.fileLimit"));
      setPreview({ filename: file.name, patch: parseSettingsPreview(await file.text()) });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      locked.current = false;
      setBusy(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const applySettings = async () => {
    if (!preview || !reviewed || !connected || locked.current) return;
    locked.current = true;
    setBusy("import");
    setMessage(null);
    try {
      await daemon.update(preview.patch, { replace: true });
      setMessage({ tone: "ok", text: t("import.imported", { count: Object.keys(preview.patch).length }) });
      setPreview(null);
      setReviewed(false);
    } catch (err) {
      setMessage({ tone: "err", text: t("import.importFailed", { message: err instanceof Error ? err.message : String(err) }) });
    } finally {
      locked.current = false;
      setBusy(null);
    }
  };

  const exportManifest = async () => {
    if (!connected || locked.current) return;
    locked.current = true;
    setBusy("manifest");
    setMessage(null);
    try {
      const [projects, tasks, sessions] = await Promise.all([
        daemonRpc.request<ProjectInfo[]>("project.list", {}),
        daemonRpc.request<TaskSummary[]>("task.list", { limit: 500 }),
        daemonRpc.request<ChatSessionInfo[]>("chat.sessions", { limit: 500 })
      ]);
      downloadJson("myagent-manifest.json", buildSettingsManifest(projects, tasks, sessions));
      setMessage({ tone: "ok", text: t("import.manifestExported") });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      locked.current = false;
      setBusy(null);
    }
  };

  return (
    <div>
      <SectionDescription desc={t("import.desc")} />

      <Card title={t("import.settings")}>
        <Row label={t("import.export")} desc={t("import.settingsDesc")}>
          <Button onClick={() => void exportSettings()} disabled={!connected || busy !== null} busy={busy === "export"}>
            <Download size={13} />
            {t("import.export")}
          </Button>
        </Row>
        <Row label={t("import.import")} desc={t("import.replaceWarning")}>
          <Button onClick={() => fileRef.current?.click()} disabled={!connected || busy !== null} busy={busy === "read"}>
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
              if (file) void previewSettings(file);
            }}
          />
        </Row>
        <SettingsConfirmDialog
          open={Boolean(preview)}
          tone="danger"
          title={preview ? t("import.preview", { name: preview.filename }) : t("import.import")}
          description={t("import.replaceWarning")}
          confirmLabel={t("import.applyReplace")}
          confirmDisabled={!connected || !reviewed || daemon.replaceSupported === false || busy !== null}
          busy={busy === "import"}
          onCancel={() => {
            setPreview(null);
            setReviewed(false);
            setMessage(null);
          }}
          onConfirm={() => void applySettings()}
        >
          {daemon.replaceSupported === false && <Note tone="warn">{t("import.replaceUnsupported")}</Note>}
          {preview && (
            <pre className="my-3 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 font-code text-xs text-fg-muted">
              {JSON.stringify(preview.patch, null, 2)}
            </pre>
          )}
          <label className="flex items-center gap-2 text-xs text-fg">
            <input
              type="checkbox"
              checked={reviewed}
              disabled={busy === "import"}
              onChange={(event) => setReviewed(event.currentTarget.checked)}
            />
            {t("import.confirmReviewed")}
          </label>
        </SettingsConfirmDialog>
        <Row label={t("import.configPath")}>
          <span className="font-code text-[11.5px] text-fg-muted">{daemon.path || "—"}</span>
        </Row>
      </Card>

      <Card title={t("import.projects")}>
        <Row label={t("import.manifest")} desc={t("import.manifestDesc")}>
          <Button onClick={() => void exportManifest()} disabled={!connected || busy !== null} busy={busy === "manifest"}>
            <Download size={13} />
            {t("import.exportManifest")}
          </Button>
        </Row>
        {onOpenProjectArchive && (
          <Row label={t("projectArchive.title")} desc={t("projectArchive.settingsDescription")}>
            <Button onClick={onOpenProjectArchive}><Archive size={13} aria-hidden />{t("projectArchive.open")}</Button>
          </Row>
        )}
      </Card>
      {message && <div role={message.tone === "err" ? "alert" : "status"}><Note tone={message.tone}>{message.text}</Note></div>}

      <Card>
        <MigrationPanel connected={connected} compact onChanged={onMigrationChanged}
          onOpenProject={onOpenMigratedProject} onOpenArchive={onOpenProjectArchive} />
      </Card>

      <Card title={t("import.localEditors")}>
        <LocalAppsImportPanel connected={connected} autoScan={false} />
      </Card>

    </div>
  );
}
