import { singleTerminalCommand } from "./terminal-request.js";
import { describe, expect, it } from "vitest";
import {
  analyzeConstraints,
  analyzeNodeConstraints,
  analyzeTurnIntent,
  isDecisionReply,
  resolveTurnIntent,
  sanitizeUserTurn
} from "./index.js";
import { ToolPolicy } from "../orchestrator/tool-policy.js";
import { resolveAdvisoryEffort } from "../model-pool/reasoning-effort.js";
import { rankExperts } from "../experts/router.js";
import { ExpertConfigSchema } from "@myagent/protocol-sdk";
import type { EmbeddingModel } from "../rag/vector.js";

describe("Unified Codex-aligned Intent Engine", () => {
  it("keeps a text-only workflow and its revisions inside the user's no-tool constraint", () => {
    const prompt = "分别核对两场人数，然后生成报告。不要调用工具、联网或读写文件。";
    const turn = analyzeTurnIntent({ prompt, orchestration: { autoWorkflow: true } });
    expect(turn.orchestration.strategy).toBe("structured_dag");
    expect(turn.constraints).toMatchObject({ noTools: true, browser: { intent: "none", blocked: true } });
    const step = ToolPolicy.fromConstraints(turn.constraints).forStep();
    step.restrict(["接下来可以恢复读取"]);
    for (const name of ["fs_readFile", "git_status", "browser_search", "pty_execCommand", "tools_select", "agent_create"]) {
      expect(step.permits(name)).toBe(false);
    }
    expect(ToolPolicy.forRequest("Do not use any tools. Just add the two numbers.").permits("fs_readFile")).toBe(false);
    expect(ToolPolicy.forRequest("不要调用工具 A，先读取清单").permits("fs_readFile")).toBe(true);
    expect(ToolPolicy.forRequest("分析这段引用\n> 不要使用工具。").permits("fs_readFile")).toBe(true);
  });

  it("strips fenced code blocks and blockquotes before analyzing constraints or edit intent", () => {
    const pastedReadOnly = [
      "修复 src/auth.ts 的登录超时问题",
      "```ts",
      "// do not modify any files; 不要修改代码; 禁止运行命令",
      "```",
      "> 只读分析，不要修改任何代码"
    ].join("\n");

    const sanitized = sanitizeUserTurn(pastedReadOnly);
    expect(sanitized.text).toBe("修复 src/auth.ts 的登录超时问题");

    const snapshot = analyzeTurnIntent({ prompt: pastedReadOnly });
    expect(snapshot.constraints.noWrite).toBe(false);
    expect(snapshot.constraints.noTerminal).toBe(false);
    expect(snapshot.constraints.readOnly).toBe(false);
    expect(snapshot.intent).toBe("edit");
    expect(ToolPolicy.forRequest(pastedReadOnly).permits("fs_editFile")).toBe(true);
    expect(ToolPolicy.forRequest(pastedReadOnly).permits("pty_execCommand")).toBe(true);
  });

  it("keeps phased read-then-write tasks consistent across turn intent and ToolPolicy", () => {
    const phased = "先只读分析审批逻辑，随后修复代码并运行 typecheck 与 vitest 验证";
    const snapshot = analyzeTurnIntent({ prompt: phased });
    expect(snapshot.constraints.phasedWrite).toBe(true);
    expect(snapshot.constraints.readOnly).toBe(false);
    expect(snapshot.constraints.noWrite).toBe(false);
    expect(snapshot.constraints.noTerminal).toBe(false);
    expect(snapshot.intent).toBe("edit");
    expect(snapshot.complexity).toBe("high");
    expect(snapshot.recommendedEffort).toBe("high");

    const policy = ToolPolicy.fromConstraints(snapshot.constraints);
    expect(policy.permits("fs_editFile")).toBe(true);
    expect(policy.permits("pty_execCommand")).toBe(true);
  });

  it("handles everyday UI mutation phrasing without misclassifying epistemic questions", () => {
    expect(resolveTurnIntent("把顶部导航栏调紧凑一点")).toBe("edit");
    expect(resolveTurnIntent("把确认按钮挪到右边")).toBe("edit");
    expect(resolveTurnIntent("帮我解决一下对这段登录报错逻辑的疑惑")).toBe("default");
    expect(resolveTurnIntent("为什么这里会报错？请解答我的疑问")).toBe("default");
  });

  it("recognizes multi-clause confirmations and structured waiting_input replies beyond 160 chars", () => {
    const longApproval =
      "方案 A 的整体分层架构非常好，我完全同意按这个方案来重构，但请注意以下四点实施细节：" +
      "1. 保持旧版 SQLite 表结构向后兼容不要破坏已有迁移脚本和历史回放记录；" +
      "2. 错误提示文案全部保持简洁中文并且不要泄露内部枚举码或系统标识；" +
      "3. 补齐对应模块的单元测试与模块边界隔离测试并确保全部通过；" +
      "4. 变更完成后给出简明验证结论。确认无误，请直接按这个方案开始动手实现吧。";
    expect(longApproval.length).toBeGreaterThan(160);
    expect(isDecisionReply(longApproval)).toBe(true);
    expect(resolveTurnIntent(longApproval, "", ["重构底层意图识别系统并优化架构"])).toBe("resume_edit");

    // Negative override still blocks write intent even in a confirmation reply.
    expect(resolveTurnIntent("方案 A 很好，但先别动手改代码，只补充细节讨论", "", ["重构底层意图识别系统"])).toBe("default");

    // Structured user.ask reply preserves edit intent only when prior goal was an edit.
    expect(
      resolveTurnIntent("第 1 轮问题的回答：\nQ1：选择第 1 项 \"自动总结\"", "", ["把记忆功能优化成自动总结"], {
        priorStatus: "waiting_input",
        explicitInputReply: true
      })
    ).toBe("resume_edit");
    expect(
      resolveTurnIntent("第 1 轮问题的回答：\nQ1：选择第 2 项 \"列表\"", "", ["请先询问周报展示方式"], {
        priorStatus: "waiting_input",
        explicitInputReply: true
      })
    ).toBe("default");
  });

  it("plans desktop actions while preserving direct questions, clarification replies and other execution boundaries", () => {
    const orchestration = { autoWorkflow: true };
    const prompt = "调用figma mcp，然后核对组件";
    for (const request of [prompt, "核对图层与样式，然后导出页面", "重构执行视图并补上测试", "帮我查看图层，整理成工作流",
      "修改 index.ts 并运行验证", "把 a.ts 和 b.ts 标题更新", "创建 result.txt，然后执行 pnpm test"]) {
      expect(analyzeTurnIntent({ prompt: request, orchestration }).orchestration)
        .toMatchObject({ strategy: "structured_dag", reason: "desktop_workflow" });
    }
    const bot = { botId: "bot", workerId: "worker", forcedExpertId: "expert-frontend-engineer" };
    expect(analyzeTurnIntent({ prompt, orchestration: { ...orchestration, ...bot } }).orchestration.reason).toBe("desktop_workflow");
    for (const scope of [
      { autoWorkflow: false }, { orchestratorMode: "single" }, { hasRunContract: true },
      { ...bot, groupId: "group" }, { untrustedEvent: true }, { workerId: "automation" }, { parentTaskId: "parent" },
      { requirePlanApproval: true }, { extraRootsCount: 2 }
    ]) {
      expect(analyzeTurnIntent({ prompt, orchestration: { ...orchestration, ...scope } }).orchestration.reason)
        .not.toBe("desktop_workflow");
    }
    for (const question of ["你好", "MCP 是什么？", "Figma MCP 怎么用", "我想了解 Figma MCP 的配置",
      "如何配置 Figma MCP？只解释，不执行。", "解释这个日志\n> 调用 figma mcp"]) {
      expect(analyzeTurnIntent({ prompt: question, orchestration }).orchestration.strategy).toBe("single_loop");
    }
    expect(analyzeTurnIntent({ prompt: "选第一项，继续", previousInputs: ["重构执行视图代码并完成测试"],
      explicitInputReply: true, priorStatus: "waiting_input", orchestration }).orchestration.reason).toBe("intent:resume_edit");
  });

  it("keeps single outcomes direct even with auto experts or restrictive wording", () => {
    const orchestration = { autoWorkflow: true, autoExpertsCount: 4 };
    for (const prompt of [
      "项目验收 P095。这是纯文本算术题，只用一行中文告诉我 31 加 16 的结果，最后写 P095 完。不要查看或修改文件，不要运行命令或工具。",
      "31 + 16", "生成一句中文标题", "调用figma mcp", "检查 package.json", "执行 pnpm typecheck",
      "run python3 --version", "翻译下面的句子，不要运行工具。",
      "在当前项目新建 result.txt 文件，内容只写入 ok。仅调用文件写入工具，不运行命令。",
      "Create result.txt with the text done", "把 src/App.tsx 中的标题改成欢迎", "请在工作区创建 docs/readme.md"
    ]) {
      expect(analyzeTurnIntent({ prompt, orchestration }).orchestration.strategy, prompt).toBe("single_loop");
      for (const boundary of [{ requirePlanApproval: true }, { untrustedEvent: true }, { groupId: "g" }, { extraRootsCount: 1 }]) {
        expect(analyzeTurnIntent({ prompt, orchestration: { ...orchestration, ...boundary } }).orchestration.strategy)
          .toBe("structured_dag");
      }
    }
  });

  it("defaults non-desktop Auto mode to single_loop and reserves structured_dag for explicit plan or boundary triggers", () => {
    const complexPrompt = "重构整个登录鉴权模块、修复 token 刷新竞态并补充单元测试";
    const defaultAuto = analyzeTurnIntent({ prompt: complexPrompt });
    expect(defaultAuto.orchestration.strategy).toBe("single_loop");
    expect(defaultAuto.orchestration.reason).toBe("codex_single_loop_default");

    const explicitPlan = analyzeTurnIntent({ prompt: complexPrompt, mode: "plan" });
    expect(explicitPlan.mode).toBe("plan");
    expect(explicitPlan.orchestration.strategy).toBe("structured_dag");

    const planApproval = analyzeTurnIntent({
      prompt: "解释 app.ts",
      orchestration: { requirePlanApproval: true }
    });
    expect(planApproval.orchestration.strategy).toBe("structured_dag");

    const multiExpert = analyzeTurnIntent({
      prompt: complexPrompt,
      orchestration: { autoExpertsCount: 2 }
    });
    expect(multiExpert.orchestration.strategy).toBe("structured_dag");

    const envDag = analyzeTurnIntent({
      prompt: complexPrompt,
      orchestration: { orchestratorMode: "dag" }
    });
    expect(envDag.orchestration.strategy).toBe("structured_dag");

    const swarm = analyzeTurnIntent({
      prompt: "请并行分工，派发给两个子智能体分别检查前后端"
    });
    expect(swarm.orchestration.strategy).toBe("native_swarm");
  });

  it("analyzes node capability needs cleanly through the shared constraint kernel", () => {
    expect(analyzeNodeConstraints("只读审查鉴权代码，不要修改任何文件")).toEqual({
      needsWrite: false,
      needsTerminal: false,
      explicitReadOnly: true
    });
    expect(analyzeNodeConstraints("修复 auth.ts 并运行 pnpm test 验证")).toEqual({
      needsWrite: true,
      needsTerminal: true,
      explicitReadOnly: false
    });
  });

  it("maps advisory reasoning effort safely to endpoint capabilities without failing on unsupported models", () => {
    expect(resolveAdvisoryEffort(["low", "medium", "high"], "low")).toBe("low");
    expect(resolveAdvisoryEffort(["low", "medium", "high"], "high")).toBe("high");
    expect(resolveAdvisoryEffort(["low", "high", "max"], "medium")).toBe("low");
    expect(resolveAdvisoryEffort(["low", "high", "max"], "high")).toBe("high");
    expect(resolveAdvisoryEffort([], "high")).toBeUndefined();
  });

  it("ranks experts using hybrid semantic similarity even when lexical tokens have zero overlap", () => {
    const experts = [
      ExpertConfigSchema.parse({
        id: "expert-a",
        name: "通用助手",
        description: "日常问答",
        domain: "general",
        skills: ["问答"],
        capabilities: ["read"],
        invocationMode: "auto",
        systemPrompt: "a",
        modelPreference: { tier: "coding", temperature: 0.2 }
      }),
      ExpertConfigSchema.parse({
        id: "expert-b",
        name: "安全审计专家",
        description: "排查越权和注入漏洞",
        domain: "engineering",
        skills: ["漏洞审计"],
        capabilities: ["read"],
        invocationMode: "auto",
        systemPrompt: "b",
        modelPreference: { tier: "reasoning", temperature: 0.2 }
      })
    ];
    // Synthetic orthogonal embeddings: English query aligns purely with Chinese security expert.
    const fakeModel: EmbeddingModel = {
      version: "test",
      dimensions: 2,
      embed(text: string) {
        if (/penetration|xss|安全|漏洞/i.test(text)) return new Float32Array([1, 0]);
        return new Float32Array([0, 1]);
      }
    };
    const ranked = rankExperts(experts, "check xss penetration risk", 2, () => fakeModel);
    expect(ranked[0].expert.id).toBe("expert-b");
    expect(ranked[0].reasons).toContain("语义高度相关");
  });
});

it("binds command receipt requests independently of presentation wording", () => {
  for (const suffix of ["，返回命令实际输出中的校验码。", "，并报告退出码。", "，告诉我结果"]) {
    expect(singleTerminalCommand("执行 node --test proof.test.mjs" + suffix)).toBe("node --test proof.test.mjs");
  }
  expect(singleTerminalCommand("Run npm test and report the exit status")).toBe("npm test");
  for (const prompt of ["执行 npm test，返回结果并写入 report.md", "不要执行 npm test，返回说明", "Run npm test and save the output"]) {
    expect(singleTerminalCommand(prompt)).toBeUndefined();
  }
  expect(analyzeConstraints("只用一行中文回答，不要调用工具。").singleLineAnswer).toBe(true);
  expect(analyzeConstraints("用一行命令运行测试").singleLineAnswer).toBeUndefined();
});
