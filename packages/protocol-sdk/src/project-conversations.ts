/** Portable plaintext project conversation export. No task, attachment, workspace or runtime IDs. */
export const PROJECT_CONVERSATION_ARCHIVE_FORMAT = "ocira-project-conversations";
export const PROJECT_CONVERSATION_ARCHIVE_VERSION = 1;
export const PROJECT_CONVERSATION_ARCHIVE_MAX_BYTES = 4 * 1024 * 1024;

export type ProjectConversationKind = "task" | "chat" | "group";
export type ProjectConversationRole = "user" | "assistant" | "system";

export interface ProjectConversationMessage {
  role: ProjectConversationRole;
  /** Optional display name, never a user or Bot identifier. */
  author?: string;
  text: string;
  createdAt: number;
}

export interface ProjectConversation {
  kind: ProjectConversationKind;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  messages: ProjectConversationMessage[];
}

export interface ProjectConversationArchive {
  format: typeof PROJECT_CONVERSATION_ARCHIVE_FORMAT;
  version: typeof PROJECT_CONVERSATION_ARCHIVE_VERSION;
  projectName: string;
  exportedAt: number;
  conversations: ProjectConversation[];
}

export interface ProjectConversationImportResult {
  added: number;
  skipped: number;
}

export interface ProjectConversationSummary extends Omit<ProjectConversation, "messages"> {
  id: string;
  messageCount: number;
  importedAt: number;
  /** Pass the last displayed cursor as before to load the next page. */
  cursor: number;
}

export interface ProjectConversationSnapshot extends ProjectConversationSummary {
  messages: ProjectConversationMessage[];
}
