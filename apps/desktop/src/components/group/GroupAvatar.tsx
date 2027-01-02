import React, { useMemo, useState } from "react";
import { BOT_AVATAR_IDS, type BotAvatarId } from "@myagent/protocol-sdk";
import { resolveBotAvatar } from "../BotAvatar";

export interface GroupAvatarMember {
  id: string;
  name: string;
  avatar?: string | null;
}

export interface GroupAvatarProps {
  groupName: string;
  members: readonly GroupAvatarMember[];
  size?: number;
  className?: string;
  ariaLabel?: string;
  /** Set true when the parent button already provides the accessible name (GC-V08). */
  decorative?: boolean;
}

const AVATAR_ID_SET = new Set<string>(BOT_AVATAR_IDS);
const URL_LIKE = /^(?:(?:https?:|data:|blob:|asset:|file:)|\/|\.\.?\/)/i;

const FALLBACK_COLORS = [
  "#e2e8f0",
  "#dbeafe",
  "#dcfce7",
  "#fef3c7",
  "#f3e8ff",
  "#ffe4e6",
  "#e0f2fe",
  "#ffedd5"
] as const;

export function stableAvatarColor(seed: string): string {
  const input = seed.trim() || "group";
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length]!;
}

export function firstChar(label: string, fallback: string): string {
  const trimmed = label.trim();
  if (!trimmed) return fallback;
  return Array.from(trimmed)[0] ?? fallback;
}

export type GroupAvatarLayout = "empty" | "single" | "pair" | "quad" | "grid9";

export interface GroupAvatarPlan {
  layout: GroupAvatarLayout;
  columns: 1 | 2 | 3;
  rows: 1 | 2 | 3;
  visibleMembers: readonly GroupAvatarMember[];
  overflowCount: number;
}

/** Deterministic mosaic layout plan per PRD §5.3 and GC-V08. */
export function buildGroupAvatarPlan(members: readonly GroupAvatarMember[]): GroupAvatarPlan {
  const count = members.length;
  if (count === 0) {
    return { layout: "empty", columns: 1, rows: 1, visibleMembers: [], overflowCount: 0 };
  }
  if (count === 1) {
    return { layout: "single", columns: 1, rows: 1, visibleMembers: members.slice(0, 1), overflowCount: 0 };
  }
  if (count === 2) {
    return { layout: "pair", columns: 2, rows: 1, visibleMembers: members.slice(0, 2), overflowCount: 0 };
  }
  if (count <= 4) {
    return { layout: "quad", columns: 2, rows: 2, visibleMembers: members.slice(0, count), overflowCount: 0 };
  }
  if (count <= 9) {
    return { layout: "grid9", columns: 3, rows: 3, visibleMembers: members.slice(0, count), overflowCount: 0 };
  }
  return { layout: "grid9", columns: 3, rows: 3, visibleMembers: members.slice(0, 8), overflowCount: count - 8 };
}

function resolveMemberImage(raw?: string | null): { src: string; bg: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (AVATAR_ID_SET.has(trimmed)) {
    const preset = resolveBotAvatar(trimmed as BotAvatarId);
    return { src: preset.src, bg: preset.bg };
  }
  if (URL_LIKE.test(trimmed)) {
    return { src: trimmed, bg: "" };
  }
  return null;
}

export function GroupAvatar({
  groupName,
  members,
  size = 36,
  className = "",
  ariaLabel,
  decorative = false
}: GroupAvatarProps) {
  const [failedKeys, setFailedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const plan = useMemo(() => buildGroupAvatarPlan(members), [members]);

  const markFailed = (key: string) => {
    setFailedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const label = ariaLabel ?? `${groupName}，${members.length} 名成员`;
  const fontSize =
    plan.layout === "empty" || plan.layout === "single"
      ? Math.max(11, Math.round(size * 0.4))
      : plan.layout === "pair" || plan.layout === "quad"
        ? Math.max(9, Math.round(size * 0.27))
        : Math.max(7, Math.round(size * 0.21));
  const overflowLabel = plan.overflowCount > 0 ? `+${plan.overflowCount}` : "";
  const overflowFontSize =
    overflowLabel.length >= 4
      ? Math.max(6, Math.round(size * 0.16))
      : overflowLabel.length === 3
        ? Math.max(6.5, Math.round(size * 0.18))
        : Math.max(7.5, Math.round(size * 0.21));

  return (
    <span
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      data-group-avatar
      data-layout={plan.layout}
      data-member-count={members.length}
      className={`gc-avatar ${className}`.trim()}
      style={{
        width: size,
        height: size,
        gridTemplateColumns: `repeat(${plan.columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${plan.rows}, minmax(0, 1fr))`
      }}
    >
      {plan.layout === "empty" ? (
        <span
          aria-hidden="true"
          data-avatar-cell="empty"
          className="gc-avatar-cell"
          style={{ backgroundColor: stableAvatarColor(groupName), fontSize }}
        >
          {firstChar(groupName, "群")}
        </span>
      ) : (
        <>
          {plan.visibleMembers.map((member) => {
            const image = resolveMemberImage(member.avatar);
            const failureKey = `${member.id}:${member.avatar ?? ""}`;
            const showImage = Boolean(image && !failedKeys.has(failureKey));
            const fallbackBg = image?.bg || stableAvatarColor(member.id || member.name);
            return (
              <span
                key={member.id}
                aria-hidden="true"
                data-avatar-cell="member"
                className="gc-avatar-cell"
                style={{ backgroundColor: fallbackBg, fontSize }}
              >
                {showImage && image ? (
                  <img
                    src={image.src}
                    alt=""
                    draggable={false}
                    decoding="async"
                    onError={() => markFailed(failureKey)}
                    className="block h-full w-full object-cover"
                  />
                ) : (
                  <span>{firstChar(member.name, "成")}</span>
                )}
              </span>
            );
          })}
          {plan.overflowCount > 0 && (
            <span
              aria-hidden="true"
              data-avatar-cell="overflow"
              className="gc-avatar-cell gc-avatar-overflow"
              style={{ fontSize: overflowFontSize }}
            >
              {overflowLabel}
            </span>
          )}
        </>
      )}
    </span>
  );
}
