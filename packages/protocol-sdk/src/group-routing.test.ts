import { describe, expect, it } from "vitest";
import { routeGroupTargets } from "./group-discussion.js";

const bots = [
  { id: "disabled", name: "休眠", enabled: false },
  { id: "lead", name: "领队", enabled: true },
  { id: "review", name: "review.c++", enabled: true },
  { id: "review2", name: "review.c++ pro", enabled: true }
];

describe("group message routing", () => {
  it("avoids default fan-out for discussion and write tasks", () => {
    for (const mode of ["chat", "task"] as const) {
      expect(routeGroupTargets(bots, "完成这个任务", mode).map(x => x.id)).toEqual(["lead"]);
    }
  });

  it("continues a quoted active Bot unless explicitly addressed to another", () => {
    expect(routeGroupTargets(bots, "继续", "chat", { replyBotId: "review" })[0]?.id).toBe("review");
    expect(routeGroupTargets(bots, "@领队，继续", "chat", { replyBotId: "review" })[0]?.id).toBe("lead");
    expect(routeGroupTargets(bots, "继续", "chat", { replyBotId: "disabled" })[0]?.id).toBe("lead");
  });

  it("supports explicit multiple, safely parses punctuation in names, and honors disabled recipients", () => {
    expect(routeGroupTargets(bots, "@review.c++ pro @领队", "task").map(x => x.id)).toEqual(["lead", "review2"]);
    expect(routeGroupTargets(bots, "@all 看一下", "chat")).toHaveLength(3);
    expect(routeGroupTargets(bots, "@休眠 修复", "task")).toEqual([]);
    expect(routeGroupTargets(bots, "team@all.example", "chat")).toHaveLength(1);
  });

  it("reserves directed board work and never runs waiting or unavailable assignees", () => {
    const items = [
      { status: "open", assigneeBotId: "review2" },
      { status: "waiting_dependency", assigneeBotId: "lead" },
      { status: "open", assigneeBotId: "disabled" }
    ];
    const route = (boardItems: typeof items, claimingIds = new Set<string>()) =>
      routeGroupTargets(bots, "@all", "board", { boardItems, claimingIds, boardSlots: 4 }).map(b => b.id);
    expect(route(items)).toEqual(["review2"]);
    expect(route(items, new Set(["review2"]))).toEqual([]);
    const mixed = [...items, { status: "open", assigneeBotId: "" }];
    expect(route(mixed)).toEqual(["review2", "lead"]);
    expect(route(mixed, new Set(["lead"]))).toEqual(["review2"]);
    expect(route(mixed, new Set(["review2"]))).toEqual(["lead"]);
    expect(routeGroupTargets(bots, "@领队 认领", "board", { boardItems: items, boardSlots: 8 })).toEqual([]);
  });

  it("only picks as many idle workers as there are uncovered board items", () => {
    expect(routeGroupTargets(bots, "@all 认领", "board", { busyIds: new Set(["lead"]), boardSlots: 1 }).map(x => x.id))
      .toEqual(["review"]);
    expect(routeGroupTargets(bots, "@all 认领", "board", { boardSlots: -1 })).toEqual([]);
  });
});
