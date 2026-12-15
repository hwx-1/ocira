import { invoke, isTauri } from "@tauri-apps/api/core";
import { daemonRpc } from "./daemon-rpc";
import { t } from "./i18n";

import {
  PROJECT_CONVERSATION_ARCHIVE_FORMAT as ARCHIVE_FORMAT,
  PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES as ARCHIVE_MAX_BYTES,
  PROJECT_CONVERSATION_ARCHIVE_VERSION as ARCHIVE_VERSION,
  type ProjectConversationArchive,
  type ProjectConversationImportResult as ArchiveCounts,
  type ProjectConversationSummary as ArchiveRecord,
  type ProjectConversationSnapshot
} from "@myagent/protocol-sdk";

export { ARCHIVE_FORMAT, ARCHIVE_MAX_BYTES, ARCHIVE_VERSION };
export type { ProjectConversationArchive, ArchiveCounts, ArchiveRecord, ProjectConversationSnapshot };
export const ARCHIVE_PAGE_SIZE = 100;

export interface ArchivePreview extends ArchiveCounts {
  projectName: string;
  destinationName: string;
  confirmationToken: string;
  conversationCount: number;
  messageCount: number;
}
export function parseArchiveHeader(value: unknown): ProjectConversationArchive {
  if (!value || typeof value !== "object" || !("format" in value) || value.format !== ARCHIVE_FORMAT) {
    throw new Error(t("projectArchive.invalid"));
  }
  if (!("version" in value) || value.version !== ARCHIVE_VERSION) {
    throw new Error(t("projectArchive.version"));
  }
  if (!("projectName" in value) || typeof value.projectName !== "string" ||
      !("exportedAt" in value) || typeof value.exportedAt !== "number" ||
      !("conversations" in value) || !Array.isArray(value.conversations)) {
    throw new Error(t("projectArchive.invalid"));
  }
  // This is a format/version gate, not trust in archive metadata or contents.
  // The local sidecar fully validates the unchanged data before preview/import.
  return value as ProjectConversationArchive;
}

export async function readLocalProjectArchive(file: Pick<File, "size" | "arrayBuffer">): Promise<ProjectConversationArchive> {
  if (file.size <= 0) throw new Error(t("projectArchive.invalid"));
  if (file.size > ARCHIVE_MAX_BYTES) throw new Error(t("projectArchive.tooLarge"));
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength > ARCHIVE_MAX_BYTES) throw new Error(t("projectArchive.tooLarge"));
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(t("projectArchive.invalid"));
  }
  return parseArchiveHeader(data);
}

export function archiveFileName(projectName: string, exportedAt: number): string {
  const safe = projectName.replace(/[\x00-\x1f\x7f/\\<>:"|?*]/g, "_").trim().replace(/^[. ]+|[. ]+$/g, "").slice(0, 72);
  const date = new Date(exportedAt);
  const day = Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 10) : "";
  return `ocira-${safe || "project"}-conversations${day ? `-${day}` : ""}.json`;
}

export async function saveProjectArchive(archive: ProjectConversationArchive): Promise<"saved" | "download" | "cancelled"> {
  // No pretty-print expansion: the exported file must stay re-importable under the same byte cap.
  const bytes = new TextEncoder().encode(JSON.stringify(archive));
  if (bytes.byteLength > ARCHIVE_MAX_BYTES) throw new Error(t("projectArchive.tooLarge"));
  const fileName = archiveFileName(archive.projectName, archive.exportedAt);
  if (isTauri()) {
    // Existing command writes exclusively to a path picked in the native
    // Save dialog. It cannot write to an archive-supplied path.
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return await invoke<boolean>("save_attachment_download", { fileName, data: btoa(binary) }) ? "saved" : "cancelled";
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return "download";
}

export const projectArchiveRpc = {
  export: (projectPath: string) => daemonRpc.request<{ archive: ProjectConversationArchive; conversationCount: number; messageCount: number }>(
    "project.conversations.export", { projectPath }),
  preview: (projectPath: string, archive: ProjectConversationArchive) => daemonRpc.request<ArchivePreview>(
    "project.conversations.preview", { projectPath, archive }),
  import: (projectPath: string, archive: ProjectConversationArchive, confirmationToken: string) => daemonRpc.request<ArchiveCounts>(
    "project.conversations.import", { projectPath, archive, confirmationToken }),
  list: (projectPath: string, before?: number) => daemonRpc.request<ArchiveRecord[]>(
    "project.conversations.list", { projectPath, limit: ARCHIVE_PAGE_SIZE, ...(before === undefined ? {} : { before }) }),
  read: (projectPath: string, id: string) => daemonRpc.request<ProjectConversationSnapshot>(
    "project.conversations.read", { projectPath, id }),
  delete: (projectPath: string, id: string) => daemonRpc.request<{ deleted: boolean }>(
    "project.conversations.delete", { projectPath, id })
};
