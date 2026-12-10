import React, { useMemo } from "react";
import { usePrefs } from "../hooks/usePrefs";
import { t, useI18n } from "../lib/i18n";
import { petGlyph } from "../lib/pets";
import type { TaskSummary } from "../lib/workspace-types";

/** 宠物悬浮件：右下角常驻，表情字符 + 最近一条任务的状态（执行中带跳动动画） */
export function PetOverlay({ tasks }: { tasks: TaskSummary[] }) {
  useI18n();
  const { prefs } = usePrefs();

  const latest = useMemo(
    () => tasks.reduce<TaskSummary | null>((best, task) => (!best || task.updatedAt > best.updatedAt ? task : best), null),
    [tasks]
  );
  if (!prefs.petVisible) return null;

  const status = latest?.status ?? "idle";
  const running = tasks.filter((task) => task.status === "running").length;
  const busy = status === "running" || status === "queued";

  return (
    <div
      className="pointer-events-none fixed right-4 bottom-4 z-40 flex items-center gap-2 rounded-full border border-line-strong bg-surface px-3 py-1.5 shadow-[0_2px_10px_rgba(0,0,0,0.08)]"
      title={latest ? `${latest.prompt.slice(0, 40)} · ${t(`pets.status.${status}`)}` : t("pets.status.idle")}
    >
      <span className={`text-xl leading-none ${busy ? "animate-bounce" : ""}`}>{petGlyph(prefs.petId, prefs.petCustom)}</span>
      <span className="text-[11.5px] text-fg-muted">
        {t(`pets.status.${status}`)}
        {running > 1 ? ` · ${running}` : ""}
      </span>
    </div>
  );
}
