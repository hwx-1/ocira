export type WorkspaceTab = "landing" | "chat" | "remote-daemon" | "jobs" | "model-pool" | "billing" | "account";

export const TAB_HASH: Record<WorkspaceTab, string> = {
  landing: "",
  chat: "#chat",
  "remote-daemon": "#console",
  jobs: "#jobs",
  "model-pool": "#models",
  billing: "#billing",
  account: "#account"
};

export function tabFromHash(hash: string): WorkspaceTab {
  if (hash === "#chat") return "chat";
  if (hash === "#console") return "remote-daemon";
  if (hash === "#jobs") return "jobs";
  if (hash === "#models") return "model-pool";
  if (hash === "#billing") return "billing";
  if (hash === "#account") return "account";
  return "landing";
}

export function rpcErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return fallback;
}