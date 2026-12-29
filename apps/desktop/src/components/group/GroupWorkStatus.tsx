import React from "react";
import {
  Circle, CircleCheck, CircleDashed, CircleHelp, CircleX, Clock3, Link2, LoaderCircle, ShieldAlert
} from "lucide-react";
import { workLabels, workTone, type WorkState } from "../../lib/group-work";

export function GroupWorkStatus({ state, label, percent, steps }: {
  state: WorkState; label?: string; percent?: number; steps?: string;
}) {
  const tone = workTone(state);
  const Icon = state === "waiting_dependency" ? Link2 : state === "waiting_input" ? CircleHelp :
    tone === "attention" ? ShieldAlert : tone === "danger" ? CircleX :
    tone === "success" ? CircleCheck : tone === "live" ? LoaderCircle :
    state === "queued" ? Clock3 : state === "open" ? CircleDashed : Circle;
  return <span className="gw-status" data-tone={tone}>
    <Icon size={14} aria-hidden="true" className={tone === "live" ? "motion-safe:animate-spin" : undefined} />
    {label ?? workLabels[state]}
    {percent != null ? <small>{percent}%</small> : steps ? <small>{steps}</small> : null}
  </span>;
}
