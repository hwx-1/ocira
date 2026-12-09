export type WorkspaceTab =
  | "threads"
  | "chat"
  | "group"
  | "files"
  | "remote-daemon"
  | "jobs"
  | "model-pool"
  | "billing"
  | "account"
  | "settings";

export const TAB_HASH: Record<WorkspaceTab, string> = {
  threads: "#tasks",
  chat: "#chat",
  group: "#group",
  files: "#files",
  "remote-daemon": "#console",
  jobs: "#jobs",
  "model-pool": "#models",
  billing: "#billing",
  account: "#account",
  settings: "#settings"
};

export function tabFromHash(hash: string): WorkspaceTab {
  switch (hash) {
    case "#chat":
      return "chat";
    case "#group":
      return "group";
    case "#files":
      return "files";
    case "#console":
      return "remote-daemon";
    case "#jobs":
      return "jobs";
    case "#models":
      return "model-pool";
    case "#billing":
      return "billing";
    case "#account":
      return "account";
    case "#settings":
      return "settings";
    default:
      return "threads";
  }
}

export function rpcErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return fallback;
}
