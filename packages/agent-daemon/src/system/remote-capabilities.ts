import { REMOTE_CAPABILITIES, groupCapabilities, groupGrants } from "@myagent/protocol-sdk";
import { pushManager } from "./push.js";
import { engineSettings } from "./settings.js";

/** Pairing, handshake, subscription and status all report the current effective grants. */
export function hostCapabilities(): string[] {
  const grants = groupGrants(engineSettings.get().remote);
  return [
    ...REMOTE_CAPABILITIES,
    ...(pushManager.harmonyEnabled ? ["notifications.harmony-push.v1"] : []),
    ...(grants.read ? [groupCapabilities.read] : []),
    ...(grants.send ? [groupCapabilities.send] : []),
    ...(grants.decide ? [groupCapabilities.decide] : [])
  ];
}
