import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { GroupBoardTaskView, GroupMessagesResult } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

type Chat = { model: string; stream: boolean; messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[] };

// Script only the model. Use the real RPC, group scheduler, tool dispatch, Git worktrees and SQLite.
test.each(["review", "draft", "repeated", "missing", "conflicting", "references", "native", "native-failed", "native-unrelated"] as const)("continuation verifies the actual files and unblocks the next worker (%s)", async mode => {
  const native = mode.startsWith("native");
  const draft = mode === "draft" || mode === "repeated";
  const gitEnv = { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@invalid",
    GIT_COMMITTER_EMAIL: "test@invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  const app = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR, env: {
    ...gitEnv, BOT_WEBHOOK_ENABLED: "0", MYAGENT_ORCHESTRATOR_MODE: "single",
    SANDBOX_MODE: draft || native ? "full-access" : "workspace-write",
    ...(native && { npm_config_offline: "true" })
  } });
  const { workspace, rpc } = app;
  const actions: string[] = [];
  const observations: string[] = [];
  const reviewTools: string[][] = [];
  const verificationTools: string[][] = [];
  const roles = ["lead", "dev", "qa"];
  let reviews = 0;
  let groupId = "";
  let callNo = 0;
  const ready = path.join(app.home, "service-ready");
  let writes = 0;
  let checks = 0;
  let resumed = false;
  let sawDraft = false;
  let retained = "";
  let sawReference = false;
  let feedback = "";
  const evidence: string[] = [];
  const board = () => rpc<GroupBoardTaskView[]>("group.board.list", { groupId });
  const history = (limit = 300) => rpc<GroupMessagesResult>("group.messages", { groupId, limit });
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const wire: Chat = JSON.parse(Buffer.concat(chunks).toString());
      if (!wire.stream) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "summary", object: "chat.completion", created: 1, model: wire.model,
          choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
        return;
      }
      const role = wire.model.replace("plan-", "");
      const last = wire.messages.at(-1);
      const tool = (name: string, input: object) => ({ tool_calls: [{ id: "step" + ++callNo, index: 0, type: "function",
        function: { name, arguments: JSON.stringify(input) } }] });
      let answer: { content: string } | ReturnType<typeof tool>;
      if (role === "lead" && JSON.stringify(wire.messages).includes("REVIEW: BLOCKED")) {
        actions.push("review");
        reviewTools.push((wire.tools ?? []).map(t => t.function.name));
        const [edit, verify] = await board();
        const directive = { action: "work", items: [{ issue: "900px / 620px", editStepId: edit?.id, verifyStepId: verify?.id }] };
        // Deliberately omit every legacy keyword from the human answer.
        reviews++;
        if (reviews === 2) feedback = JSON.stringify(last?.content);
        if (native) answer = { content: "工具链可用。\nREVIEW: PASS" };
        else if (mode === "missing" && reviews === 1) answer = { content: "两项已核对。TEMP_REVIEW" };
        else if (mode === "conflicting" && reviews === 1) answer = { content: "不能给出 REVIEW: PASS\nREVIEW: BLOCKED\nREVIEW: PASS" };
        else if (mode === "references" && reviews === 1) answer = { content: "TEMP_REVIEW\nREVIEW: BLOCKED " +
          JSON.stringify({ action: "work", items: [{ issue: "900px / 620px", verifyStepId: "another_group" }] }) };
        else answer = { content: reviews > 1 && mode !== "references" ? "位置稳定。\nREVIEW: PASS" :
          "The tools moved.\nREVIEW: BLOCKED " + JSON.stringify(directive) };
      } else if (role === "lead") {
        actions.push("plan");
        answer = { content: "分工\n" + "```dispatch\n" + JSON.stringify(native ? [
          { id: "setup", bot: "dev", kind: "edit", goal: "解除Tauri原生运行环境阻塞",
            work: "优先使用现有工具链，实际执行 npm run desktop:dev，交付启动命令与运行证据。不修改项目源码。",
            inputs: ["package.json"], outputs: [] }
        ] : [
          { id: "step1", bot: "dev", kind: "edit", goal: "实现布局", work: "新增 layout.css，写入初始布局", outputs: ["layout.css"] },
          { id: "step2", bot: "qa", kind: "verify", goal: "验证布局", work: "读取 layout.css 核对布局", dependsOn: ["step1"] }
        ]) + "\n```" };
      } else if (native && role === "dev") {
        const names = (wire.tools ?? []).map(t => t.function.name);
        verificationTools.push(names);
        if (!checks++ && names.includes("pty_execCommand")) {
          actions.push(role);
          answer = tool("pty_execCommand", { command: mode === "native-unrelated" ? "node -v" : "npm run desktop:dev" });
        } else {
          observations.push(JSON.stringify(last?.content));
          answer = { content: "环境核验完毕。\n[VERIFY_PASSED]" };
        }
      } else if (draft && role === "dev") {
        evidence.push(JSON.stringify(last?.content)?.slice(-180) ?? "");
        if (last?.role !== "tool") {
          actions.push(role);
          if (resumed) sawDraft ||= JSON.stringify(wire.messages).includes("已带入上次草稿");
          if (retained) sawReference ||= JSON.stringify(wire.messages).includes(retained);
          if (writes === 0) {
            writes++;
            answer = tool("fs_writeFile", { filePath: "layout.css", newContent: "/* BEFORE */\n", reason: "写入初版" });
          } else answer = tool("fs_readFile", { filePath: "layout.css" });
        } else if (!JSON.stringify(last.content).includes("exitCode")) {
          if (checks++ > 9) throw new Error("check loop");
          answer = tool("pty_execCommand", { command: "node --test verify.cjs", readOnly: true });
        } else answer = { content: "已核对现有文件和检查结果。" };
      } else if (last?.role !== "tool") {
        actions.push(role);
        if (role === "qa") verificationTools.push((wire.tools ?? []).map(t => t.function.name));
        answer = role === "dev" && !reviews ? tool("fs_writeFile", {
          filePath: "layout.css", newContent: "/* BEFORE */\n", reason: "写入初版"
        }) : tool("fs_readFile", { filePath: "layout.css" });
      } else if (role === "dev" && reviews && JSON.stringify(last.content).includes("BEFORE")) {
        answer = tool("fs_writeFile", { filePath: "layout.css", newContent: "/* AFTER */\n", reason: "调整操作区" });
      } else {
        if (role === "qa") observations.push(JSON.stringify(last.content));
        answer = { content: role === "dev" ? "已更新 layout.css。" : "核对完成。\n[VERIFY_PASSED]" };
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta: object, finish_reason: string | null) => res.write("data: " + JSON.stringify({
        id: "request", model: wire.model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }]
      }) + "\n\n");
      emit({ role: "assistant" }, null);
      emit(answer, null);
      emit({}, "content" in answer ? "stop" : "tool_calls");
      res.end("data: [DONE]\n\n");
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  try {
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: workspace, env: { ...process.env, ...gitEnv }, stdio: "pipe", encoding: "utf8"
    }).trim();
    git("init", "-q", "-b", "main");
    if (draft || native) {
      // Git reports a checkout's dependency symlink as untracked even when
      // the linked directory is ignored. Both edit and verify must settle.
      fs.mkdirSync(path.join(workspace, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(workspace, ".gitignore"), "node_modules/\n");
      git("add", "--", ".gitignore");
    }
    if (native) {
      fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({
        name: "launch-test", private: true, scripts: {
          "desktop:dev": "node -e \"console.log('desktop-startup-proof');process.exit(" + (mode === "native-failed" ? 7 : 0) + ")\""
        }
      }));
      git("add", "package.json");
    }
    if (draft) {
      fs.writeFileSync(path.join(workspace, "verify.cjs"), [
        'const fs = require("node:fs");',
        'if (!fs.readFileSync("layout.css","utf8").includes("BEFORE")) process.exit(1);',
        'if (!fs.existsSync(' + JSON.stringify(ready) + ')) process.exit(1);'
      ].join("\n"));
      git("add", "--", "verify.cjs");
    }
    git("commit", "--allow-empty", "-qm", "init");
    const base = git("rev-parse", "HEAD");
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    await rpc("settings.update", { patch: { execution: { groupChatAutoDispatch: true }, approval: { policy: "never", allowedWritePaths: ["layout.css"] } } });
    const memberIds: string[] = [];
    for (const name of roles) {
      const id = "plan-" + name;
      await rpc("models.createLogicalModel", { id, displayName: id, capabilities: ["tool_use", "coding"] });
      await rpc("models.addEndpoint", { logicalModelId: id, providerType: "openai-compatible", baseUrl,
        actualModelName: id, apiKey: "fixture" });
      const bot = await rpc<{ id: string }>("bot.create", { name, preferredModelId: id, approvalMode: "policy" });
      memberIds.push(bot.id);
    }
    groupId = (await rpc<{ id: string }>("group.create", { name: "验收", projectPath: workspace,
      isolation: "worktree", memberIds, coordinatorBotId: memberIds[0] })).id;
    async function waitFor(state: "paused" | "completed", afterChecks = -1) {
      const deadline = Date.now() + 25_000;
      for (;;) {
        const result = await history();
        if (result.plan?.state === state && checks > afterChecks) return result;
        if (Date.now() > deadline || result.plan?.state === "paused" && (reviews > 1 || native) ||
          native && result.plan?.state === "completed") {
          throw new Error(JSON.stringify({ state, actions, observations, verificationTools, plan: result.plan, board: await board(),
            messages: result.messages.slice(-6).map(m => m.content.slice(-200)) }));
        }
        await delay(75);
      }
    }
    const send = (content: string, requestId: string) => rpc("group.send", { groupId, mode: "chat", content, requestId });
    if (native) {
      await send("开始按计划解除 Tauri 原生运行环境阻塞，验证启动，不修改项目源码。", "original");
      const end = await waitFor(mode === "native" ? "completed" : "paused");
      expect(verificationTools[0]).toContain("pty_execCommand");
      for (const tools of verificationTools) {
        expect(tools).not.toContain("fs_writeFile");
        expect(tools).not.toContain("fs_editFile");
        expect(tools).not.toContain("agent_create");
      }
      expect(verificationTools[0]).toContain("fs_readFile");
      expect((await board())[0]?.status).toBe(mode === "native" ? "completed" : "failed");
      if (mode !== "native-unrelated") expect(observations.join(" ")).toContain("desktop-startup-proof");
      expect(end.plan?.state).toBe(mode === "native" ? "completed" : "paused");
      expect(end.messages.some(m => m.content.includes("未取得相对于任务基线"))).toBe(false);
      expect(git("rev-parse", "HEAD")).toBe(base);
      return;
    }
    await send(mode === "missing" ? "开始按计划新增 layout.css，只核对文件内容。" : "开始实现布局，补齐验收", "original");
    const paused = await waitFor(mode === "missing" ? "completed" : "paused");
    if (mode === "missing" || mode === "conflicting" || mode === "references") {
      expect(actions).toEqual(["plan", "dev", "qa", "review", "review"]);
      expect(reviewTools).toEqual([[], []]);
      expect(feedback).toContain("只读补验");
      expect(feedback).not.toContain("TEMP_REVIEW");
      expect(feedback).not.toContain("another_group");
      expect(paused.plan?.reviewCount).toBe(1);
      expect((await board()).map(t => t.status)).toEqual(["completed", "completed"]);
      expect(paused.messages.filter(m => m.meta?.reviewCorrection)).toHaveLength(1);
      expect(paused.messages.map(m => m.content).join(" ")).not.toMatch(/REVIEW:|TEMP_REVIEW|another_group/);
      if (mode === "missing") {
        expect(paused.messages.filter(m => m.meta?.reviewVerdict === "PASS")).toHaveLength(1);
        expect(paused.messages.some(m => m.content.includes("没有收到可核验"))).toBe(false);
      } else if (mode === "references") {
        expect(feedback).toContain("只允许 BLOCKED");
        expect(paused.plan?.continuation).toBe("repair");
        expect(paused.messages.filter(m => m.meta?.reviewVerdict === "BLOCKED")).toHaveLength(1);
      } else {
        expect(paused.plan?.continuation).toBe("review");
        expect(paused.messages.some(m => m.meta?.reviewVerdict)).toBe(false);
        expect(paused.messages.at(-1)?.content).toContain("只重新验收");
        const previous = (await board()).map(t => t.taskId);
        await send("继续", "retry-review");
        const accepted = await waitFor("completed");
        expect(accepted.plan?.reviewCount).toBe(2);
        expect((await board()).map(t => t.taskId)).toEqual(previous);
        expect(actions.slice(5)).toEqual(["review"]);
      }
      expect(git("rev-parse", "HEAD")).toBe(base);
      return;
    }
    if (draft) {
      const [failed, downstream] = await board();
      expect(failed?.status, JSON.stringify({ checks, actions, evidence, failed: failed?.error })).toBe("failed");
      expect(downstream?.taskId).toBeNull();
      expect(checks).toBeGreaterThan(0);
      resumed = true;
      let original: string | undefined;
      if (mode === "repeated") {
        // The second try has its own draft. A user also reviewed and committed
        // the first one on its original branch before the next continuation.
        original = git("worktree", "list", "--porcelain").split("\n")
          .filter(line => line.startsWith("worktree ")).map(line => line.slice(9))
          .find(root => fs.existsSync(path.join(root, "layout.css")));
        if (!original) throw new Error("Initial worktree missing");
        const priorChecks = checks;
        await send("继续", "still-blocked");
        const again = await waitFor("paused", priorChecks);
        const [second, locked] = await board();
        expect(again.plan?.sourceId).toBe(paused.plan!.sourceId);
        expect(second?.taskId).not.toBe(failed?.taskId);
        expect(second?.status).toBe("failed");
        expect(second?.error).toBe(failed?.error);
        expect(locked?.taskId).toBeNull();
        expect(sawDraft).toBe(true);
        expect(again.messages.some(m => m.content.includes("已连续 2 次因相同原因受阻"))).toBe(true);
        sawDraft = false;
        fs.writeFileSync(path.join(original, "layout.css"), "/* REVIEWED */\n");
        git("-C", original, "add", "--", "layout.css");
        git("-C", original, "commit", "-qm", "review");
        retained = git("-C", original, "rev-parse", "HEAD");
      }
      fs.writeFileSync(ready, "ready");
      const before = checks;
      await send("继续", "resume");
      await send("继续", "resume");
      const final = await waitFor("completed");
      expect(final.plan?.sourceId).toBe(paused.plan!.sourceId);
      expect((await board()).map(row => row.status)).toEqual(["completed", "completed"]);
      expect((await board())[0]?.taskId).not.toBe(failed?.taskId);
      expect(sawDraft).toBe(true);
      expect(writes).toBe(1);
      expect(checks).toBeGreaterThan(before);
      expect(final.messages.filter(m => m.meta?.restoredFiles === 1)).toHaveLength(original ? 2 : 1);
      if (original) {
        expect(sawReference).toBe(true);
        expect(git("-C", original, "rev-parse", "HEAD")).toBe(retained);
        expect(fs.readFileSync(path.join(original, "layout.css"), "utf8")).toBe("/* REVIEWED */\n");
      }
      expect(observations.join(" ")).toContain("BEFORE");
      expect(git("rev-parse", "HEAD")).toBe(base);
      expect(fs.existsSync(path.join(workspace, "layout.css"))).toBe(false);
      return;
    }
    expect(paused.plan, JSON.stringify({ actions, observations, board: await board(),
      messages: paused.messages.slice(-6).map(m => m.content.slice(-200)) })).toMatchObject({ continuation: "repair", reviewCount: 1 });
    const verdict = paused.messages.find(m => m.meta?.reviewVerdict === "BLOCKED");
    expect(verdict?.content).toBe("The tools moved.");
    expect(JSON.stringify((await history(1)).plan)).not.toContain("editStepId");
    expect((await history(1)).plan).toEqual(paused.plan);
    await send("开始", "resume");
    await send("开始", "resume");
    const completed = await waitFor("completed");
    expect(completed.plan).toMatchObject({ sourceId: paused.plan!.sourceId, reviewCount: 2 });
    expect(actions).toEqual(["plan", "dev", "qa", "review", "dev", "qa", "review"]);
    expect(reviewTools).toEqual([[], []]);
    for (const names of verificationTools) {
      expect(names).toContain("fs_readFile");
      expect(names).not.toContain("fs_writeFile");
      expect(names).not.toContain("fs_editFile");
    }
    expect(observations).toHaveLength(2);
    expect(observations[0]).toContain("BEFORE");
    expect(observations[1]).toContain("AFTER");
    expect((await board()).map(t => t.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(fs.existsSync(path.join(workspace, "layout.css"))).toBe(false);
  } finally {
    relay.closeAllConnections();
    relay.close();
    await app.stop();
  }
}, 85_000);
