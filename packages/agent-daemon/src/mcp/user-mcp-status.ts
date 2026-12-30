import type { UserMcpRuntimeStatus } from "@myagent/protocol-sdk";

const statuses = new Map<string, UserMcpRuntimeStatus>();

export function getUserMcpStatus(serverId: string): UserMcpRuntimeStatus | undefined {
  return statuses.get(serverId);
}

export function listUserMcpStatuses(serverIds: readonly string[]): Record<string, UserMcpRuntimeStatus> {
  const result: Record<string, UserMcpRuntimeStatus> = {};
  for (const id of serverIds) {
    const item = statuses.get(id);
    if (item) result[id] = item;
  }
  return result;
}

export function setUserMcpStatus(serverId: string, status: UserMcpRuntimeStatus): UserMcpRuntimeStatus {
  statuses.set(serverId, status);
  return status;
}

export function clearUserMcpStatus(serverId: string): void {
  statuses.delete(serverId);
}

export function resetAllUserMcpStatuses(): void {
  statuses.clear();
}
