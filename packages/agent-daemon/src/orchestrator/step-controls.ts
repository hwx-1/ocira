import type { CoreTool } from "ai";
import { taskToolRestrictions } from "./tool-profile.js";

export const NO_DELEGATION = /(?:不(?:要|用|得|能)|禁止|无需|(?<!分)别)[^，。；！？,.;!?\n]{0,20}(?:并行|分工|派发|子智能体|子\s*agent)|\b(?:do not|don't|never|without)\s+(?:delegate|spawn)\b/iu;

/** The SDK, independent Provider and verification retries share these live
 * limits. Restrictive updates apply to every subsequent tool snapshot. */
export function createStepControls(options: {
  noDelegation: boolean;
  limits?: ReturnType<typeof taskToolRestrictions>;
  snapshot?: () => Record<string, CoreTool>;
  steer?: (updates: string[]) => void;
}) {
  const { limits, snapshot, steer } = options;
  let noDelegation = options.noDelegation;
  return {
    getStepTools: snapshot && (() => {
      const current = snapshot();
      if (!noDelegation) return current;
      return Object.fromEntries(Object.entries(current).filter(([name]) =>
        !/^(?:agent[._](?:create|publishTask)|task[._]spawn|worker[._]message)$/u.test(name)));
    }),
    onSteering: (updates: string[]) => {
      noDelegation ||= updates.some(update => NO_DELEGATION.test(update));
      steer?.(updates);
      if (!limits) return;
      for (const update of updates) {
        const next = taskToolRestrictions(update);
        limits.noWrite ||= next.noWrite;
        limits.noTerminal ||= next.noTerminal;
      }
    }
  };
}
