export type WorkspaceTab = "chat" | "billing" | "account" | "settings";

export const TAB_HASH: Record<WorkspaceTab, string> = {
  chat: "#chat",
  billing: "#billing",
  account: "#account",
  settings: "#settings"
};

export function tabFromHash(hash: string): WorkspaceTab {
  switch (hash) {
    case "#billing":
      return "billing";
    case "#account":
      return "account";
    case "#settings":
      return "settings";
    default:
      return "chat";
  }
}

export function rpcErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return fallback;
}
