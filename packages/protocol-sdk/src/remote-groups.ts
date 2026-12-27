import type { EngineSettings } from "./settings.js";
export { groupAccess, groupCapabilities } from "./remote-group-access.js";

export function groupGrants(scope: EngineSettings["remote"]) {
  const read = scope.enabled && scope.allowGroupRead === true;
  const send = read && scope.allowDispatch && scope.allowGroupDispatch === true;
  // A decision can wake a worker and change the board.
  const decide = send && scope.allowApprovals && scope.allowGroupDecisions === true;
  return { read, send, decide };
}
