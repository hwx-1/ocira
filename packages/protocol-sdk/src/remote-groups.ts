import type { EngineSettings } from "./settings.js";

// Keep the dependency-free client decoder and the host grant calculation together.
// Absence of a capability is a denial, including on old or disconnected hosts.
export const groupCapabilities = {
  read: "remote.groups.read.v1",
  send: "remote.groups.send.v1",
  decide: "remote.groups.decide.v1"
} as const;

export function groupGrants(scope: EngineSettings["remote"]) {
  const read = scope.enabled && scope.allowGroupRead === true;
  const send = read && scope.allowDispatch && scope.allowGroupDispatch === true;
  // A decision can wake a worker and change the board.
  const decide = send && scope.allowApprovals && scope.allowGroupDecisions === true;
  return { read, send, decide };
}

export function groupAccess(capabilities: readonly string[]) {
  const read = capabilities.includes(groupCapabilities.read);
  const send = read && capabilities.includes(groupCapabilities.send);
  return { read, send, decide: send && capabilities.includes(groupCapabilities.decide) };
}
