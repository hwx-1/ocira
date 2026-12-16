import { REMOTE_CAPABILITIES } from "@myagent/protocol-sdk";
import { pushManager } from "./push.js";

/** 配对、握手、订阅和状态页使用同一份宿主能力；不修改协议的默认能力或固定握手向量。 */
export function hostCapabilities(): string[] {
  return pushManager.harmonyEnabled
    ? [...REMOTE_CAPABILITIES, "notifications.harmony-push.v1"]
    : [...REMOTE_CAPABILITIES];
}
