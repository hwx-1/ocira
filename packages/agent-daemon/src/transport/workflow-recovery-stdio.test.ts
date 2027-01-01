import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";
import { CONTINUE_WORKFLOW } from "../orchestrator/workflow/resume.js";
import type { TaskInput } from "@myagent/protocol-sdk";

type Event = { type: string; status?: string; round?: number; attemptId?: string; finalAnswer?: string; finalAnswerKind?: string;
  followUp?: { nextSteps: { label: string; prompt: string }[] };
  input?: TaskInput; plan?: { nodes: { id: string }[] }; approved?: boolean };
const step = (id: string, title: string, dependsOn: string[], verify = false) => ({
  id, title, instruction: title, dependsOn, expertId: "general-assistant", isVerificationStep: verify
});

// Only the model is a fixture. Exercise the real OS sandbox, approval, stdio,
// scheduler, receipt transaction, question card and subsequent continuation.
it.skipIf(process.platform === "win32").each([
  "failure", "login", "report", "version", "shell-guess", "diagnosis", "alias", "setter-failed", "node-proof",
  ...(process.platform === "darwin" ? ["nvm-lookup", "nvm-rejected"] as const : [])
] as const)(
  "settles and resumes only the unfinished workflow (%s)", async scenario => {
    const nvm = scenario === "nvm-lookup" || scenario === "nvm-rejected";
    const daemon = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR,
      env: { SANDBOX_MODE: "full-access", MYAGENT_ORCHESTRATOR_MODE: "auto", ...(nvm && { SHELL: "/bin/zsh" }) } });
    let planning = 0, first = 0, probes = 0, reports = 0, missed = 0;
    const diagnosis = scenario === "diagnosis";
    let busyDuringProbe: boolean | undefined;
    const probeTitle = scenario === "login" || diagnosis ? "运行 ./probe.sh 核验服务状态" : "核验服务状态";
    const guess = scenario === "shell-guess";
    const alias = scenario === "alias", badSetup = scenario === "setter-failed";
    const nodeProof = scenario === "node-proof";
    const version = scenario === "version" || guess || alias || badSetup || nvm;
    let premature = 0;
    const model = "workflow-recovery";
    const server = createServer(async (req, res) => {
      if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts).toString());
      if (!body.stream) {
        planning++;
        const plan = { goalSummary: "核对环境并交付", nodes: diagnosis ? [
          { ...step("probe", probeTitle, [], true), verificationKind: "operation" },
          step("analysis", "分析服务阻塞原因", ["probe"]),
          { ...step("report", "生成服务诊断与本地处理建议汇总", ["analysis"], true), verificationKind: "operation" }
        ] : [step("inspect", "先核对配置", []),
          step("probe", probeTitle, ["inspect"], true), step("report", "交付检查结果", ["probe"])] };
        const name = body.tools?.[0]?.function.name;
        const message = name ? { role: "assistant", content: null,
          tool_calls: [{ id: "plan", type: "function", function: { name, arguments: JSON.stringify(plan) } }] }
          : { role: "assistant", content: JSON.stringify(plan) };
        res.setHeader("content-type", "application/json").end(JSON.stringify({
          id: "plan", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }]
        }));
        return;
      }
      const messages = body.messages as { role: string; content: string }[];
      const user = [...messages].reverse().find(m => m.role === "user");
      const request = JSON.stringify(user?.content);
      const last = messages.at(-1)!;
      const reply = last.role === "tool" || request.includes("指定命令已有最终回执");
      const probe = request.includes("【当前子任务目标】" + probeTitle);
      // An unsupported success claim on resume must trigger exactly one
      // request for current evidence, with no duplicate terminal invocation.
      const skipCall = scenario === "login" && probe && !reply && probes === 1 && !missed;
      if (skipCall) missed++;
      const action = (nodeProof || version || probe) && !reply && !skipCall;
      if (diagnosis && action) {
        busyDuringProbe = (await daemon.rpc<{ updateBusy?: boolean }>("system.diagnostics", {})).updateBusy;
      }
      if (request.includes("【当前子任务目标】先核对配置")) first++;
      const setting = version && request.includes("【当前子任务目标】执行请求的设置");
      if (action && setting) first++;
      else if (action) probes++;
      if (!version && !reply && !probe && !request.includes("【当前子任务目标】先核对配置")) reports++;
      // Deliberately claim the wrong runtime passed. The host must compare
      // the observed version and must not replay the successful setter.
      const prematureFailure = version && !badSetup && reply && first === 1 && probes === 0;
      if (prematureFailure) premature++;
      const text = prematureFailure ? "只设置了主版本 2，并未证明精确匹配 v2.3.4。PRIVATE_MODEL_TEXT\n[VERIFY_FAILED]" :
        version || skipCall ? "检查完成。\n[VERIFY_PASSED]" :
        reply ? (JSON.stringify(messages.filter(m => m.role === "tool").at(-1)).includes("READY_PROBE") ? "探测通过。\n[VERIFY_PASSED]" :
        "未通过。PRIVATE_MODEL_TEXT\n[VERIFY_FAILED]") : first && !reports ? "已核对配置。" : "已汇总可用证据。";
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: object, finish_reason: string | null) => res.write("data: " + JSON.stringify({
        id: "s", model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }]
      }) + "\n\n");
      if (action) {
        send({ role: "assistant" }, null);
        // A verifier may propose the previous setter and the actual probe in
        // parallel, including after resume. Only the probe may reach approval.
        const commands = nvm ? [setting ? "nvm alias default 24" : "zsh -lic 'node -v'"] :
          nodeProof ? ["node -v"] : version ? setting ? ["./configure.sh"] : guess && probes === 1 ?
          ["zsh -lic 'echo $ZSH_VERSION'", "zsh -lic 'zsh --version'", "./configure.sh --version"] :
          ["sh -c './configure.sh'", "./runtime --version; echo $?", "./runtime --version"] : ["./probe.sh"];
        send({ tool_calls: commands.map((command, index) => ({
          index, id: "probe_" + probes + "_" + index, type: "function", function: {
            name: "pty_execCommand", arguments: JSON.stringify({ command, readOnly: !setting })
          }
        })) }, null);
      } else send({ role: "assistant", content: text }, null);
      send({}, action ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    });
    try {
      writeFileSync(join(daemon.workspace, "configure.sh"), "#!/bin/sh\n" +
        (badSetup ? "exit 7\n" : alias ? "echo 2 > ready || exit 8\necho configured\n" : "echo configured\n"), { mode: 0o700 });
      writeFileSync(join(daemon.workspace, "runtime"),
        "#!/bin/sh\nif [ -f ready ]; then echo v2.3.4; else echo v1.2.3; fi\n", { mode: 0o700 });
      writeFileSync(join(daemon.workspace, "probe.sh"), "#!/bin/sh\nif [ -f ready ]; then echo READY_PROBE; exit 0; fi\n" +
        (scenario === "failure" ? "echo SERVICE_UNAVAILABLE" : "echo 'HTTP 401 Unauthorized'") + "\nexit 9\n", { mode: 0o700 });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768,
        capabilities: ["tool_use", "coding", "reasoning"] });
      await daemon.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
        baseUrl: "http://127.0.0.1:" + port + "/v1", actualModelName: model, apiKey: "fixture" });
      if (nvm) {
        writeFileSync(join(daemon.home, "..", ".zshrc"),
          'nvm() { print -r -- "$*" >> "$HOME/calls"; }\nnode() { [[ -f "$HOME/calls" ]] && echo v24.14.0; }\n');
      }
      await daemon.rpc("settings.update", { patch: { approval: { policy: nvm ? "always" : "never" } } });
      if (diagnosis) expect(await daemon.rpc("system.diagnostics", {})).toMatchObject({ updateBusy: false });
      if (guess) writeFileSync(join(daemon.workspace, "ready"), "ready");
      const { taskId } = await daemon.rpc<{ taskId: string }>("task.start", {
        workspace: daemon.workspace, isolation: "local", preferredModelId: model, strict: true, autoWorkflow: true,
        prompt: nvm ? "执行 nvm alias default 24，使新终端默认使用 v24.14.0" :
          nodeProof ? "全新 shell 验证默认 Node 版本" : version ? "执行 ./configure.sh，使新终端默认使用 v2.3.4" :
          diagnosis ? "检查当前项目并运行 ./probe.sh 核验服务状态或认证阻塞事实，汇总诊断结论与本机处理步骤。" :
          scenario === "login" ? "核对项目配置，然后运行 ./probe.sh 核验服务状态并交付报告" : "核对项目配置，然后运行服务状态检查并交付报告"
      });
      const replay = async () => (await daemon.rpc<{ events: { event: Event }[] }>("task.events", { taskId })).events.map(r => r.event);
      const finish = async (round: number) => (await replay()).find(e => e.type === "task.finished" && e.round === round);
      if (nvm) {
        const seen = new Set<string>();
        const commands: string[] = [];
        const denied = scenario === "nvm-rejected";
        await expect.poll(async () => {
          for (const event of await replay()) {
            if (event.type !== "approval.required") continue;
            const { approvalId, payload } = event as Event & { approvalId: string; payload: { command: string } };
            if (seen.has(approvalId)) continue;
            seen.add(approvalId);
            commands.push(payload.command);
            await daemon.rpc("approval.resolve", { approvalId, approved: !denied || commands.length === 1 });
          }
          return finish(1);
        }, { timeout: 15_000 }).toBeTruthy();
        expect(commands).toEqual(["nvm alias default 24", "zsh -lic 'nvm alias default 24'",
          ...denied ? [] : ["zsh -lic 'node -v'"]]);
        expect((await finish(1))?.status).toBe(denied ? "failed" : "completed");
        const readCalls = () => readFileSync(join(daemon.home, "..", "calls"), "utf8");
        if (denied) expect(readCalls).toThrow(/ENOENT/u);
        else expect(readCalls()).toBe("alias default 24\n");
        return;
      }
      await expect.poll(() => finish(1), { timeout: 15_000 }).toBeTruthy();
      const initial = (await finish(1))!;
      if (nodeProof) {
        expect(initial.status, JSON.stringify(initial)).toBe("completed");
        expect(initial.finalAnswer).toMatch(/Node\.js 版本为 v\d+\.\d+\.\d+/u);
        expect(initial.finalAnswer).not.toContain("PRIVATE_MODEL_TEXT");
        expect(probes).toBe(1);
        expect((await replay()).filter(e => e.type === "approval.resolved")).toHaveLength(1);
        return;
      }
      if (badSetup) {
        expect(initial.status).toBe("failed");
        expect(initial.finalAnswer).toContain("退出码 7");
        expect([planning, first, probes, reports]).toEqual([0, 1, 0, 0]);
        return;
      }
      if (version) expect(premature).toBe(1);
      if (guess || alias) {
        expect(initial.status, JSON.stringify((await replay()).filter(e => e.type === "pty.stdout" || e.type === "task.finished"))).toBe("completed");
        expect(initial.finalAnswer).not.toContain("PRIVATE_MODEL_TEXT");
        expect([planning, first, probes, reports]).toEqual([0, 1, guess ? 2 : 1, 0]);
        expect((await replay()).filter(e => e.type === "approval.resolved").map(e => e.approved)).toEqual([true, true]);
        const stats = await daemon.rpc<{ reliability: { issues: unknown[] } }>("system.diagnostics", {});
        expect(stats.reliability.issues).toContainEqual(expect.objectContaining({ code: "verification", recovered: 1 }));
        return;
      }
      if (diagnosis) {
        expect(initial.status, JSON.stringify(initial)).toBe("completed");
        expect(initial.finalAnswer).toContain("HTTP 401");
        expect(initial.finalAnswer).toContain("无法证明安装完成或服务可用");
        expect(initial.finalAnswer).not.toContain("PRIVATE_MODEL_TEXT");
        expect([planning, first, probes, reports]).toEqual([1, 0, 1, 0]);
        expect(busyDuringProbe).toBe(true);
        expect((await replay()).filter(e => e.type === "approval.resolved").map(e => e.approved)).toEqual([true]);
        const stats = await daemon.rpc<{ reliability: { issues: unknown[] } }>("system.diagnostics", {});
        expect(stats.reliability.issues).toContainEqual(expect.objectContaining({ code: "authorization", affected: 1, recovered: 0 }));
        return;
      }
      expect(initial.status, JSON.stringify(initial)).toBe(version || scenario === "failure" ? "failed" : "waiting_input");
      expect(initial.finalAnswerKind).toBe(initial.status === "failed" ? "failure_report" : undefined);
      expect(initial.finalAnswer).toContain(version ? "要求的版本" : scenario === "failure" ? "退出码 9" : "认证");
      expect(initial.finalAnswer).not.toContain("PRIVATE_MODEL_TEXT");
      expect([first, probes, reports]).toEqual([1, 1, 0]);
      writeFileSync(join(daemon.workspace, "ready"), "ready");
      if (initial.input) {
        const { round, requestId } = initial.input;
        await daemon.rpc("task.followUp", { taskId, inputReply: {
          round, requestId, answers: [{ choice: scenario === "report" ? 1 : 0 }]
        } });
      } else {
        const prompt = initial.followUp?.nextSteps.find(s => s.label === "继续未完成的步骤")?.prompt;
        expect(prompt).toBe(CONTINUE_WORKFLOW);
        await daemon.rpc("task.followUp", { taskId, autoWorkflow: true, prompt });
      }
      await expect.poll(() => finish(2), { timeout: 15_000 }).toBeTruthy();
      const next = (await finish(2))!;
      expect(next.status, JSON.stringify(next)).toBe("completed");
      expect(next.attemptId).not.toBe(initial.attemptId);
      expect(next.finalAnswer).toContain(version ? "检查完成" : "已汇总可用证据");
      const trace = await replay();
      expect(trace.filter(e => e.type === "dag.plan_created").at(-1)?.plan?.nodes.map(n => n.id))
        .toEqual(version ? ["r2_step_2"] : scenario === "report" ? ["r2_summary_only"] : ["r2_probe", "r2_report"]);
      expect([planning, first, probes, reports]).toEqual(version ? [0, 1, 2, 0] : [1, 1, scenario === "report" ? 1 : 2, 1]);
      expect(missed).toBe(Number(scenario === "login"));
      expect(trace.filter(e => e.type === "approval.resolved").map(e => e.approved)).toEqual(Array(probes + Number(version)).fill(true));
    } finally {
      await daemon.stop();
      server.close();
      server.closeAllConnections();
    }
  }, 50_000);
