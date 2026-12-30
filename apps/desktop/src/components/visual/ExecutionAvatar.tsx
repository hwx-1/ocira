import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import orion from "../../assets/execution-avatars/orion.png";
import indigo from "../../assets/execution-avatars/indigo.png";
import jasmine from "../../assets/execution-avatars/jasmine.png";
import mira from "../../assets/execution-avatars/mira.png";
import kimi from "../../assets/execution-avatars/kimi.png";
import daisy from "../../assets/execution-avatars/daisy.png";
import { agentHash } from "./agent-visual-model";

// Workflow experts have IDs but no user-chosen Bot portrait. Keep their identity
// stable when the plan is filtered, reordered, or opened from the transcript.
const faces = [orion, indigo, jasmine, mira, kimi, daisy];
const builtIn = new Map([
  [DEFAULT_GENERAL_EXPERT_ID, orion], ["default-agent", orion], ["expert-product-manager", orion],
  ["expert-fullstack-coder", indigo], ["expert-test-verifier", jasmine]
]);

export function ExecutionAvatar({ id, size }: { id: string; size: number }) {
  const src = builtIn.get(id) ?? faces[agentHash(id) % faces.length];
  return <img src={src} width={size} height={size} className="shrink-0 select-none" alt="" draggable={false}
    style={{ borderRadius: "38%" }} />;
}
