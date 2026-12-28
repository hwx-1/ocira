import type {
  ExplicitReasoningEffort, OfficialModelEntry, OfficialModelProtocol, ReasoningEffort
} from "@myagent/protocol-sdk";
import type { ProviderEndpoint } from "./gateway.js";

type EffortEndpoint = Pick<ProviderEndpoint, "providerType" | "baseUrl" | "actualModelName" | "extraConfig">;

function originOf(ep: EffortEndpoint): string | undefined {
  try { return new URL(ep.baseUrl || "https://api.openai.com/v1").origin; } catch { return undefined; }
}

export function usesNativeResponses(ep: EffortEndpoint): boolean {
  return ep.providerType === "openai-compatible" && !ep.extraConfig?.localAppKind
    && originOf(ep) === "https://api.openai.com"
    && /^gpt-6(?:\.\d+)?-(?:astra|sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(ep.actualModelName);
}

/** Only native vendor URLs with known model IDs, or explicitly declared compatible routes.
 * A display name (or generic 'reasoning' capability) is never proof of wire support. */
export function endpointEfforts(ep: EffortEndpoint, cloud?: OfficialModelEntry): ExplicitReasoningEffort[] {
  if (ep.providerType === "official-cloud") {
    return cloud?.protocol === "gemini" ? [] : cloud?.reasoning_efforts ?? [];
  }
  if (ep.providerType !== "openai-compatible" || ep.extraConfig?.localAppKind) return [];
  if (ep.extraConfig?.reasoningEfforts) return ep.extraConfig.reasoningEfforts;
  const origin = originOf(ep);
  const name = ep.actualModelName;
  if (origin === "https://api.deepseek.com" && /^(deepseek-flash|deepseek-v4-(flash|pro))$/.test(name)) {
    return ["low", "high", "max"];
  }
  if (origin !== "https://api.openai.com") return [];
  if (name === "gpt-6.3-astra") return ["low", "medium", "high", "xhigh", "max"];
  if (/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) {
    return ["minimal", "low", "medium", "high"];
  }
  if (/^(?:o1|o3|o3-mini|o4-mini|gpt-5\.[12456](?:-mini|-nano)?|gpt-6(?:\.1|\.2)?-(?:astra|sol))(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) {
    return ["low", "medium", "high"];
  }
  return [];
}

export function resolveAdvisoryEffort(
  supported: readonly ExplicitReasoningEffort[],
  advisory?: Extract<ExplicitReasoningEffort, "low" | "medium" | "high">
): ExplicitReasoningEffort | undefined {
  if (!advisory || supported.length === 0) return undefined;
  if (supported.includes(advisory)) return advisory;
  // Map medium onto the closest available tier when a vendor only exposes low/high.
  if (advisory === "medium") {
    if (supported.includes("low")) return "low";
    if (supported.includes("high")) return "high";
  }
  if (advisory === "low" && supported.includes("minimal")) return "minimal";
  if (advisory === "high" && supported.includes("max")) return "max";
  return undefined;
}

/** The pinned SDK drops reasoning options for Responses model IDs it does not
 * recognise (including relay aliases). Apply the override at the actual wire
 * boundary, before vendor-specific tool continuity/credential handling. */
export function withReasoningEffort(
  baseFetch: typeof fetch,
  protocol: OfficialModelProtocol,
  effort?: ReasoningEffort
): typeof fetch {
  if (!effort || effort === "default") return baseFetch;
  return (input, init) => {
    if (protocol === "gemini" || typeof init?.body !== "string") {
      throw new Error("当前请求无法传递所选推理强度，请选择默认档位");
    }
    const body = JSON.parse(init.body) as Record<string, unknown>;
    // Reasoning requests may reject custom sampling parameters entirely.
    delete body.temperature;
    delete body.top_p;
    if (protocol === "responses") {
      body.reasoning = { ...(body.reasoning as object | undefined), effort };
    } else {
      body.reasoning_effort = effort;
    }
    return baseFetch(input, { ...init, body: JSON.stringify(body) });
  };
}
