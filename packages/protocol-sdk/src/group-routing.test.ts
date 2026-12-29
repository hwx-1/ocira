import { describe, expect, it } from "vitest";
import {
  extractGroupConclusion,
  extractGroupDispatchPlans,
  extractGroupPlanOptions,
  isGroupActionableInstruction,
  isGroupDiscussionOnly, isGroupProgressQuery, isGroupResume, isGroupStartCommand, isUserExecutionGoAhead,
  resolveAutoGroupMode,
  routeGroupTargets,
  stripGroupDispatchBlocks
} from "./group-discussion.js";

const bots = [
  { id: "disabled", name: "休眠", enabled: false },
  { id: "lead", name: "领队", enabled: true },
  { id: "review", name: "review.c++", enabled: true },
  { id: "review2", name: "review.c++ pro", enabled: true }
];

describe("group message routing", () => {
  it("单纯网页导航留在群聊，明确开工、启动服务和项目操作仍走执行流程", () => {
    for (const text of ["@前端 打开浏览器看看 https://example.org", "启动内置浏览器", "打开本地页面 localhost:3000"]) {
      expect(resolveAutoGroupMode("chat", text, { autoDispatch: true }), text).toEqual({ mode: "chat", autoSwitched: false });
      expect(resolveAutoGroupMode("task", text), text).toEqual({ mode: "task", autoSwitched: false });
      expect(isGroupActionableInstruction(text)).toBe(false);
    }
    for (const text of ["打开浏览器预览，然后修复页面", "启动项目并打开浏览器", "打开应用", "打开本地服务并运行测试", "实现一个浏览器"]) {
      expect(resolveAutoGroupMode("chat", text), text).toMatchObject({ mode: "task", reason: "execution" });
    }
  });

  it("六人群中单独 @产品 时，只唤醒产品", () => {
    const members = ["后端", "产品", "全栈", "总控", "前端", "架构"].map(name => ({ id: name, name, enabled: true }));
    for (const mode of ["chat", "task"] as const) {
      expect(routeGroupTargets(members, "@产品 你再看看", mode)).toEqual([members[1]]);
    }
  });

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
    expect(routeGroupTargets(bots, "＠ 休眠 修复", "task")).toEqual([]);
    expect(routeGroupTargets(bots, "＠ review.c++，修复", "task")).toEqual([bots[2]]);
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

  it("honors an explicit multi-selection before text mentions, in member order", () => {
    expect(routeGroupTargets(bots, "派活", "task", { targetIds: ["review", "lead"] }).map(x => x.id))
      .toEqual(["lead", "review"]);
    // 显式选择不再叠加正文里的 @：停用成员不会因为被 @ 而复活
    expect(routeGroupTargets(bots, "@休眠 修复", "task", { targetIds: ["disabled", "review"] }).map(x => x.id))
      .toEqual(["review"]);
    // 空选择保持旧行为（按 @ 或默认成员路由）
    expect(routeGroupTargets(bots, "@all 看一下", "chat", { targetIds: [] })).toHaveLength(3);
    expect(routeGroupTargets(bots, "仅默认", "task", { targetIds: ["not-a-member"] })).toEqual([]);
    const items = [{ status: "open", assigneeBotId: "" }, { status: "open", assigneeBotId: "" }];
    expect(routeGroupTargets(bots, "", "board", { targetIds: ["review", "lead"], busyIds: new Set(["lead"]), boardItems: items, boardSlots: 4 }).map(x => x.id))
      .toEqual(["review"]);
  });
});

describe("group conclusion and multi-bot dispatch extraction", () => {
  const ctx = {
    members: [
      { id: "fe", name: "前端主程", enabled: true, persona: "负责界面与交互" },
      { id: "be", name: "后端主程", enabled: true, persona: "负责接口与守护进程" },
      { id: "off", name: "休眠", enabled: false }
    ],
    tasks: []
  };

  it("extracts multi-member parallel tasks from ```dispatch JSON block and strips it for display", () => {
    const raw = [
      "讨论达成一致，下面按分工并行开工：",
      "```dispatch",
      JSON.stringify([
        { bot: "前端主程", goal: "统一群聊输入区", work: "合并成员多选与立即开工开关" },
        { bot: "后端主程", goal: "支持多成员自动派活", work: "解析结构化 dispatch 块并并行创建 worktree" }
      ]),
      "```"
    ].join("\n");

    const plans = extractGroupDispatchPlans(raw, ctx, true);
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({ suggestedBotId: "fe", goal: "统一群聊输入区" });
    expect(plans[1]).toMatchObject({ suggestedBotId: "be", goal: "支持多成员自动派活" });
    expect(stripGroupDispatchBlocks(raw)).toBe("讨论达成一致，下面按分工并行开工：");
  });

  it("does not falsely reject conclusions containing technical '如果' or '例如：'", () => {
    const reply = [
      "结论：",
      "任务目标：修复群聊自动派活误杀",
      "具体工作：如果回复包含技术说明（例如：处理边界条件），不再误判为暂缓。",
      "交付物：代码与单测",
      "验收要求：vitest 通过",
      "建议执行机器人：后端主程"
    ].join("\n");
    const plan = extractGroupConclusion(reply, ctx, true);
    expect(plan).toMatchObject({ goal: "修复群聊自动派活误杀", suggestedBotId: "be" });
  });

  it("extracts per-member breakdown lists into parallel dispatch plans", () => {
    const reply = [
      "分工如下：",
      "- @前端主程：重构群聊输入区并增加一键派活按钮",
      "- @后端主程：升级自动派活引擎支持多成员并行开工"
    ].join("\n");
    const plans = extractGroupDispatchPlans(reply, ctx, true);
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => p.suggestedBotId)).toEqual(["fe", "be"]);
  });

  it("detects explicit user go-ahead signals while ignoring questions and deferrals", () => {
    expect(isUserExecutionGoAhead("好，按这个方案开始做吧")).toBe(true);
    expect(isUserExecutionGoAhead("直接开工")).toBe(true);
    expect(isUserExecutionGoAhead("要不要现在开工？")).toBe(false);
    expect(isUserExecutionGoAhead("先别开工，继续讨论")).toBe(false);
  });

  it("extracts A/B/C/D plan options from ```options block and waits for user selection before auto-dispatching", () => {
    const raw = [
      "我整理了三个方案供选择：",
      "```options",
      JSON.stringify({
        question: "请选择要落地的重构方案",
        options: [
          { key: "A", title: "统一输入区 + 自动派活", summary: "保留单一入口，讨论出结论自动开工", recommended: true, bots: ["前端主程", "后端主程"] },
          { key: "B", title: "仅修复自动派活识别", summary: "改动最小，保留原有切换按钮", bots: ["后端主程"] },
          { key: "C", title: "全部走任务板审批", summary: "每步人工审批后再执行" }
        ]
      }),
      "```"
    ].join("\n");

    const proposal = extractGroupPlanOptions(raw);
    expect(proposal?.question).toBe("请选择要落地的重构方案");
    expect(proposal?.options.map((o) => o.key)).toEqual(["A", "B", "C"]);
    expect(proposal?.options[0]).toMatchObject({ recommended: true, bots: ["前端主程", "后端主程"] });
    expect(stripGroupDispatchBlocks(raw)).toBe("我整理了三个方案供选择：");
    // 有备选方案块且没有 dispatch 块时，等待用户点选 A/B/C，不抢先自动派活
    expect(extractGroupDispatchPlans(raw, ctx, true)).toEqual([]);
  });

  it("extracts A/B/C/D options from natural Markdown headings (方案 A / 方案 B / 方案一 / 方案二)", () => {
    const md = [
      "### 方案 A：渐进式重构（推荐）",
      "复用现有事件流，先统一输入区和自动派活。",
      "",
      "### 方案 B：推倒重写",
      "重写群聊状态机与持久化表结构。"
    ].join("\n");
    const proposal = extractGroupPlanOptions(md);
    expect(proposal?.options).toHaveLength(2);
    expect(proposal?.options[0]).toMatchObject({ key: "A", title: "渐进式重构", recommended: true });
    expect(proposal?.options[1]).toMatchObject({ key: "B", title: "推倒重写" });

    const cn = "方案一：最小修复\n只改正则。\n方案二：彻底重构\n引入结构化协议。";
    const cnProposal = extractGroupPlanOptions(cn);
    expect(cnProposal?.options.map((o) => o.key)).toEqual(["A", "B"]);
  });
});

describe("群聊开工意图", () => {
  it.each(["开始", "开始吧", "那就开始！", "好，那你就开始", "@总控，开始", "@all开始", "现在开始执行"])(
    "简短的开工指令足以授权当前范围 %s", text => {
      expect(isGroupStartCommand(text)).toBe(true);
      expect(isUserExecutionGoAhead(text)).toBe(true);
      expect(resolveAutoGroupMode("chat", text)).toMatchObject({ mode: "task", reason: "execution" });
    }
  );

  it.each(["那你就开始消除工具区回弹，确保停止前后整个操作区布局稳定", "开始处理剩余阻塞", "请开始复测 900px 和 620px"])(
    "带具体要求的开工指令保留执行意图和新范围 %s", text => {
      expect(isGroupStartCommand(text)).toBe(false);
      expect(isUserExecutionGoAhead(text)).toBe(true);
      expect(isGroupActionableInstruction(text)).toBe(true);
    }
  );

  it.each(["开始？", "可以开始吗", "开始之前先讨论", "开始讨论", "「开始」", "我说开始不应该直接开始吗？",
    "按钮文字改成开始", "先别开始", "开始消除回弹前先等我确认", "那你就开始消除回弹，可以吗？",
    "> 开始", "```\n开始\n```", "先只讨论，开始修复前等我确认", "开始，先别开工"])(
    "提问、引用或暂缓不算开工 %s", text => {
      expect(isGroupStartCommand(text)).toBe(false);
      expect(isGroupActionableInstruction(text)).toBe(false);
    }
  );

  it.each([
    "@所有人 开始干活，但先不要修改文件", "@all 先给出方案，确认后开始",
    "开始实现，但要等我的确认", "@所有人 不要改无关文件，等我说开始",
    "@所有人 只需要分析，不需要执行", "@all 先给我实现方案，等我确认后再执行",
    "@所有人 优化方案有哪些", "@all 讨论一下，帮我优化登录页",
    "@所有人 请不要开始干活", "@all 我们讨论一下怎么实现这个 fix",
    "请先分析，等我批准再动手", "可以开始开发了吗", "先分析再执行可以吗"
  ])("暂缓和询问优先于动作关键词 %s", text => {
    expect(isGroupDiscussionOnly(text)).toBe(true);
    expect(isUserExecutionGoAhead(text)).toBe(false);
  });
  it.each(["@所有人 开始干活，先分析哪些人参与", "@总控 现在开始按照刚才的分工干活",
    "@资深后端工程师 你也根据架构师下发的任务进行开发", "@all 先分析再执行",
    "@所有人 开始干活，不要改无关文件", "＠所有人开始开发，不要修改其他模块",
    "@所有人 开始实现我的这个体验优化"])("识别明确授权 %s", text => {
    expect(isUserExecutionGoAhead(text)).toBe(true);
  });
  it("支持中文标点分隔指令", () => {
    expect(isGroupResume("@总控，继续")).toBe(true);
    expect(isGroupProgressQuery("@总控：查看进度")).toBe(true);
  });
  it("引用和代码块中的停顿或开工词不会污染真实群聊意图", () => {
    const pastedHold = "@所有人 开始干活\n```ts\n// 不要修改文件，仅讨论\n```\n> 先别开工";
    expect(isGroupDiscussionOnly(pastedHold)).toBe(false);
    expect(isUserExecutionGoAhead(pastedHold)).toBe(true);
    const pastedGo = "@所有人 先讨论一下\n```\n开始干活，直接开工\n```";
    expect(isGroupDiscussionOnly(pastedGo)).toBe(true);
    expect(isUserExecutionGoAhead(pastedGo)).toBe(false);
  });

  it("在群内讨论与立即开工之间自动判断并切换模式", () => {
    for (const go of [
      "开始执行实现吧",
      "@all 开始进行实现",
      "@资深前端工程师 开始执行实现吧",
      "好，那你开始执行实现吧",
      "按刚才的方案来吧",
      "没问题，开始吧",
      "@资深前端工程师 启动应用并验证按钮布局",
      "@资深前端工程师 打开页面操作验证一下",
      "@资深前端工程师 帮我修复这个按钮错位"
    ]) {
      expect(isGroupActionableInstruction(go), go).toBe(true);
      expect(resolveAutoGroupMode("chat", go, { autoDispatch: true }), go).toMatchObject({
        mode: "task", autoSwitched: true, reason: "execution"
      });
    }
    // 普通查询/沟通不误升为立即开工
    for (const chat of ["检查组件规格", "@Auto 检查公开交接", "@all 收到请回答", "讨论 OG_TEXT"]) {
      expect(isGroupActionableInstruction(chat), chat).toBe(false);
      expect(resolveAutoGroupMode("chat", chat, { autoDispatch: true }), chat).toEqual({
        mode: "chat", autoSwitched: false
      });
    }
    // 关闭自动派活时不自动升级为立即开工
    expect(resolveAutoGroupMode("chat", "开始执行实现吧", { autoDispatch: false })).toEqual({
      mode: "chat", autoSwitched: false
    });
    // 处于立即开工但发送讨论/疑问/查进度时自动降级为群内讨论
    for (const talk of ["这个方案有什么风险", "你怎么看这个方案", "先讨论一下再决定", "先聊聊这个需求"]) {
      expect(resolveAutoGroupMode("task", talk, { autoDispatch: true }), talk).toMatchObject({
        mode: "chat", autoSwitched: true, reason: "discussion"
      });
    }
    expect(resolveAutoGroupMode("task", "@总控 查看进度", { autoDispatch: true })).toMatchObject({
      mode: "chat", autoSwitched: true, reason: "progress"
    });
  });
});
