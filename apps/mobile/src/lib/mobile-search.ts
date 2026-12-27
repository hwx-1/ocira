import type { CloudTaskSummary, MobileBotInfo, MobileGroupInfo } from "./types";

/** Search only the loaded records in the selected scope. All query terms must match. */
export function taskSearch(query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return (task: Pick<CloudTaskSummary, "title" | "prompt" | "workspacePath" | "branchName" | "workspaceName" | "deviceName">, project?: string) => {
    if (!terms.length) return true;
    const text = [task.title, task.prompt, task.workspaceName, project, task.workspacePath, task.deviceName, task.branchName]
      .filter(Boolean).join("\n").toLowerCase();
    return terms.every(term => text.includes(term));
  };
}

/** Keep member identity separate from the displayed name, which need not be unique. */
export function groupParticipants(groups: readonly MobileGroupInfo[], bots: Record<string, MobileBotInfo>) {
  const ids = new Set(groups.flatMap(group => group.memberIds));
  return Array.from(ids).map(id => bots[id]).filter((bot): bot is MobileBotInfo => Boolean(bot));
}
