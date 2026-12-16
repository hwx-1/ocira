import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import type { DagNodeStatus, ExpertConfig, LogicalModel } from "@myagent/protocol-sdk";
import { CliRpcClient } from "./rpc-client.js";

interface PendingApproval {
  approvalId: string;
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: string;
  summary: string;
  payload: { command?: string; filePath?: string; unifiedDiff?: string };
}

interface NodeBadge {
  id: string;
  title: string;
  expertId: string;
  status: DagNodeStatus;
}

interface AppProps {
  wsUrl: string;
  workspace: string;
  isolation?: "local" | "worktree";
  initialPrompt?: string;
}

export function App({ wsUrl, workspace, isolation, initialPrompt }: AppProps) {
  const { exit } = useApp();
  const clientRef = useRef<CliRpcClient | null>(null);
  const initialDispatchedRef = useRef(false);
  const lastTaskIdRef = useRef<string | null>(null);

  const [connected, setConnected] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [experts, setExperts] = useState<ExpertConfig[]>([]);
  const [logicalModels, setLogicalModels] = useState<LogicalModel[]>([]);
  const [modelSelection, setModelSelection] = useState<{ preferredModelId?: string; strict: boolean }>({ strict: false });
  const modelSelectionRef = useRef(modelSelection);
  modelSelectionRef.current = modelSelection;
  const [input, setInput] = useState("");
  const [streamLog, setStreamLog] = useState<string>("");
  const [nodes, setNodes] = useState<Record<string, NodeBadge>>({});
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);

  const currentApproval = approvals[0];
  const deciding = useRef<string | null>(null);

  useEffect(() => {
    const client = new CliRpcClient(wsUrl);
    clientRef.current = client;

    const unsubConn = client.onConnectionChange((ok) => {
      setConnected(ok);
      if (!ok) setApprovals([]);
    });

    // 鉴权引导完成后（开放接入 / Token 续验 / 密码登录）再拉取专家与模型目录
    const unsubAuth = client.onAuthChange((required) => {
      setAuthRequired(required);
      if (!required) {
        setAuthError(null);
        setPassword("");
        client.listExperts().then((list) => setExperts(list || [])).catch(() => {});
        client.getModelPoolSnapshot().then((snap) => setLogicalModels(snap.logicalModels || [])).catch(() => {});
        if (initialPrompt && !initialDispatchedRef.current) {
          initialDispatchedRef.current = true;
          dispatchPrompt(client, initialPrompt);
        }
      }
    });

    const unsubEv = client.onEvent((ev) => {
      if (ev.type === "dag.plan_created") {
        const next: Record<string, NodeBadge> = {};
        for (const n of ev.plan.nodes) {
          next[n.id] = { id: n.id, title: n.title, expertId: n.expertId, status: "pending" };
        }
        setNodes(next);
      } else if (ev.type === "dag.node_update") {
        if (!["planner", "summary", "orchestrator-error"].includes(ev.nodeId)) {
          setNodes((prev) => ({
            ...prev,
            [ev.nodeId]: {
              id: ev.nodeId,
              title: ev.title || prev[ev.nodeId]?.title || ev.nodeId,
              expertId: ev.expertId,
              status: ev.status
            }
          }));
        }
        if (ev.outputChunk) {
          setStreamLog((prev) => (prev + ev.outputChunk).slice(-6000));
        }
      } else if (ev.type === "pty.stdout") {
        setStreamLog((prev) => (prev + ev.chunk).slice(-6000));
      } else if (ev.type === "models.updated") {
        client.getModelPoolSnapshot().then((snap) => setLogicalModels(snap.logicalModels || [])).catch(() => {});
      } else if (ev.type === "approval.required") {
        // 重连补拉可能重复推送同一审批，按 approvalId 去重
        setApprovals((prev) =>
          prev.some((a) => a.approvalId === ev.approvalId) ? prev : [...prev, ev]
        );
      } else if (ev.type === "approval.resolved" || ev.type === "plan.review_resolved" ||
                 ev.type === "approval.expired" || ev.type === "plan.review_expired") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
      } else if (ev.type === "task.finished") {
        setApprovals((prev) => prev.filter((a) => a.taskId !== ev.taskId));
        if (ev.taskId === lastTaskIdRef.current && ev.receiptSummary) {
          setStreamLog((prev) => (prev + `\n${ev.receiptSummary}\n`).slice(-6000));
        }
        if (ev.taskId === lastTaskIdRef.current && ev.error) {
          setStreamLog((prev) => (prev + `\n⚠️ ${ev.error}\n`).slice(-6000));
        }
      }
    });

    client.connect();
    return () => {
      unsubConn();
      unsubAuth();
      unsubEv();
    };
  }, [wsUrl, initialPrompt, workspace, isolation]);

  const dispatchPrompt = async (client: CliRpcClient, text: string) => {
    setNodes({});
    const sel = modelSelectionRef.current;
    const modelTag = sel.preferredModelId ? ` [模型: ${sel.preferredModelId}${sel.strict ? " · 锁定" : ""}]` : "";
    setStreamLog(`▶ 派发指令至多专家编排引擎${modelTag}: ${text}\n`);
    const res = await client.startTask({
      prompt: text,
      workspace,
      isolation,
      preferredModelId: sel.preferredModelId,
      strict: sel.strict || undefined
    }).catch(err => {
      setStreamLog(prev => (prev + `⚠️ 派发失败 ${String(err)}\n`).slice(-6000));
      return null;
    });
    if (!res) return;
    if (res.isolation) {
      const target = res.isolation === "worktree" ? `工作树 ${res.branch ?? res.taskId}` : "本地目录";
      setStreamLog(prev => (prev + `执行位置 · ${target}\n`).slice(-6000));
    }
    lastTaskIdRef.current = res.taskId;
    if (res.status === "queued") {
      setStreamLog((prev) => (prev + `⏳ 并发槽位已满，任务 ${res.taskId} 排队中（/cancel 可取消）\n`).slice(-6000));
    }
  };

  useInput((char, key) => {
    if (key.ctrl && char === "c") {
      exit();
      return;
    }

    if (currentApproval && clientRef.current && !deciding.current && /^[yn]$/i.test(char)) {
      const { approvalId } = currentApproval;
      deciding.current = approvalId;
      void clientRef.current.resolveApproval(approvalId, char.toLowerCase() === "y")
        .then(result => {
          setApprovals(prev => prev.filter(row => row.approvalId !== approvalId));
          if (!result.resolved) setStreamLog(prev => (prev + "审批已失效，请检查最新任务状态。\n").slice(-6000));
        })
        .catch(() => setStreamLog(prev => (prev + "审批未确认，请重试或检查连接。\n").slice(-6000)))
        .finally(() => { deciding.current = null; });
    }
  });

  const handleLoginSubmit = async (val: string) => {
    const trimmed = val.trim();
    if (!trimmed || !clientRef.current || authBusy) return;
    if (trimmed === "/exit" || trimmed === "/quit") {
      exit();
      return;
    }
    setAuthBusy(true);
    setAuthError(null);
    try {
      await clientRef.current.login(trimmed);
      setStreamLog((prev) => (prev + "\n🔓 登录成功，会话已保存（30 天内免密进入）\n").slice(-6000));
    } catch (err) {
      const message =
        typeof err === "object" && err !== null && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setAuthError(message);
    } finally {
      setAuthBusy(false);
      setPassword("");
    }
  };

  const handleSubmit = async (val: string) => {
    const trimmed = val.trim();
    if (!trimmed || !clientRef.current || !connected || authRequired) return;
    if (trimmed === "/exit" || trimmed === "/quit") {
      exit();
      return;
    }
    if (trimmed === "/model" || trimmed.startsWith("/model ")) {
      handleModelCommand(trimmed);
      setInput("");
      return;
    }
    if (trimmed === "/cancel") {
      setInput("");
      const taskId = lastTaskIdRef.current;
      if (!taskId) {
        setStreamLog((prev) => (prev + "⚠️ 暂无可取消的任务（先派发一个任务）\n").slice(-6000));
        return;
      }
      try {
        const res = await clientRef.current.cancelTask(taskId);
        setStreamLog((prev) => (prev + (res.cancelled ? `⏹ 已请求取消任务 ${taskId}\n` : `⚠️ 取消失败: ${res.message || "任务可能已结束"}\n`)).slice(-6000));
      } catch (err) {
        setStreamLog((prev) => (prev + `⚠️ 取消请求失败: ${String(err)}\n`).slice(-6000));
      }
      return;
    }
    if (trimmed === "/queue") {
      setInput("");
      try {
        const rows = await clientRef.current.listTasks(30);
        const live = rows.filter((r) => r.status === "queued" || r.status === "running");
        const lines = live.length === 0
          ? "📭 队列为空（/enqueue <指令> 入队积压任务）\n"
          : "📋 任务队列:\n" + live.map((r) =>
              `  [${r.status === "running" ? "运行中" : r.claimedBy ? "排队中" : r.claimMode === "manual" ? "待认领" : "积压"}] ${r.id} P${r.priority} ${r.prompt.slice(0, 60)}`
            ).join("\n") + "\n";
        setStreamLog((prev) => (prev + lines).slice(-6000));
      } catch (err) {
        setStreamLog((prev) => (prev + `⚠️ 队列查询失败: ${String(err)}\n`).slice(-6000));
      }
      return;
    }
    if (trimmed === "/claim" || trimmed.startsWith("/claim ")) {
      setInput("");
      const targetId = trimmed.slice(6).trim() || undefined;
      try {
        const res = await clientRef.current.claimTask({ workerId: "cli", taskId: targetId });
        if (res.claimed && res.taskId) {
          lastTaskIdRef.current = res.taskId;
          setStreamLog((prev) => (prev + `✋ 已认领任务 ${res.taskId}: ${(res.prompt || "").slice(0, 80)}\n`).slice(-6000));
        } else {
          setStreamLog((prev) => (prev + `⚠️ 认领失败: ${res.message || "无可认领任务"}\n`).slice(-6000));
        }
      } catch (err) {
        setStreamLog((prev) => (prev + `⚠️ 认领请求失败: ${String(err)}\n`).slice(-6000));
      }
      return;
    }
    if (trimmed.startsWith("/enqueue ")) {
      setInput("");
      let rest = trimmed.slice(9).trim();
      const manual = rest.startsWith("--manual ");
      if (manual) rest = rest.slice(9).trim();
      if (!rest) {
        setStreamLog((prev) => (prev + "⚠️ 用法: /enqueue [--manual] <任务指令>\n").slice(-6000));
        return;
      }
      try {
        const res = await clientRef.current.enqueueTask({ prompt: rest, workspace, isolation, claimMode: manual ? "manual" : "auto" });
        const target = res.isolation === "worktree" ? " · 工作树" : res.isolation === "local" ? " · 本地目录" : "";
        setStreamLog((prev) => (prev + `📥 已入队 ${res.taskId}（${manual ? "等待认领 /claim" : "空闲槽位自动执行"}${target}）\n`).slice(-6000));
      } catch (err) {
        setStreamLog((prev) => (prev + `⚠️ 入队失败: ${String(err)}\n`).slice(-6000));
      }
      return;
    }
    setInput("");
    await dispatchPrompt(clientRef.current, trimmed);
  };

  // /model 列出可选模型；/model <id> 选定；/model <id> lock 锁定不降级；/model auto 恢复智能路由
  const handleModelCommand = (cmd: string) => {
    const args = cmd.split(/\s+/).slice(1);
    if (args.length === 0) {
      const list = logicalModels
        .map((m) => `  - ${m.id}  (${m.displayName})`)
        .join("\n");
      setStreamLog(
        (prev) =>
          (prev +
            `\n🧩 可选逻辑模型:\n${list}\n用法: /model <id> [lock] | /model auto\n当前: ${modelSelection.preferredModelId ?? "auto"}${modelSelection.strict ? " · 锁定" : ""}\n`).slice(-6000)
      );
      return;
    }
    if (args[0] === "auto") {
      setModelSelection({ strict: false });
      setStreamLog((prev) => (prev + "\n🧩 已恢复智能路由（按能力自动匹配 + 自动降级）\n").slice(-6000));
      return;
    }
    const target = logicalModels.find((m) => m.id === args[0]);
    if (!target) {
      setStreamLog((prev) => (prev + `\n⚠️ 模型 "${args[0]}" 不存在，输入 /model 查看可选列表\n`).slice(-6000));
      return;
    }
    const strict = args[1] === "lock";
    setModelSelection({ preferredModelId: target.id, strict });
    setStreamLog(
      (prev) =>
        (prev + `\n🧩 已选择模型 ${target.id}${strict ? "（锁定：故障不降级）" : "（故障时按降级链自动切换）"}\n`).slice(-6000)
    );
  };

  const nodeList = Object.values(nodes);

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      {/* 1. 顶部状态栏 */}
      <Box borderStyle="round" borderColor={connected ? "cyan" : "red"} paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">
          ⚡ MyAgent CLI (多专家协同终端)
        </Text>
        <Text color={connected ? (authRequired ? "yellow" : "green") : "red"}>
          {connected
            ? authRequired
              ? "● 已连接 Daemon · 需要登录"
              : `● 已连接 Daemon (${experts.length} 位专家就绪)`
            : "○ 未连接 Daemon (请先启动 pnpm daemon:dev)"}
        </Text>
      </Box>

      <Box marginTop={0} paddingX={1} justifyContent="space-between">
        <Text dimColor>工作区: {workspace}</Text>
        <Text color={modelSelection.preferredModelId ? "yellow" : "gray"}>
          模型: {modelSelection.preferredModelId ?? "auto"}{modelSelection.strict ? " 🔒" : ""} (/model 切换)
        </Text>
      </Box>

      {/* 2. 实时 DAG 节点矩阵 */}
      {nodeList.length > 0 && (
        <Box flexDirection="column" borderStyle="single" borderColor="blue" paddingX={1} marginTop={1}>
          <Text bold color="blue">
            🔀 DAG 协同进度:
          </Text>
          {nodeList.map((n) => (
            <Box key={n.id} gap={1}>
              <Text color={statusColor(n.status)}>[{n.status.toUpperCase()}]</Text>
              <Text bold>{n.title}</Text>
              <Text dimColor>({n.expertId})</Text>
            </Box>
          ))}
        </Box>
      )}

      {/* 3. 流式输出与终端回显区 */}
      <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} marginTop={1}>
        <Text bold color="gray">
          📡 实时专家思考与终端流:
        </Text>
        <Text dimColor>{streamLog || "(等待任务派发...)"}</Text>
      </Box>

      {/* 4. 登录门禁：Daemon 已设置访问密码且当前会话未鉴权 */}
      {connected && authRequired ? (
        <Box flexDirection="column" borderStyle="double" borderColor="yellow" paddingX={1} marginTop={1}>
          <Text bold color="yellow">
            🔒 本机 Agent 引擎已启用访问密码（在桌面端设置）
          </Text>
          <Text dimColor>输入访问密码登录后即可派发任务与审批；会话保存于 ~/.myagent/cli-session.json，30 天内免密。</Text>
          {authError && <Text color="red">⚠️ {authError}</Text>}
          <Box marginTop={1}>
            <Text color="yellow">密码 ❯ </Text>
            <TextInput
              value={password}
              onChange={setPassword}
              onSubmit={handleLoginSubmit}
              mask="*"
              placeholder={authBusy ? "登录中..." : "输入访问密码并回车 (/exit 退出)"}
            />
          </Box>
        </Box>
      ) : currentApproval ? (
        <Box flexDirection="column" borderStyle="double" borderColor="yellow" paddingX={1} marginTop={1}>
          <Text bold color="yellow">
            {currentApproval.actionType === "terminal.complete" ? "复核 CLI 本轮结果（Y 确认并提交 / N 保留草稿）" : "⚠️ 待审批高危操作 (按 Y 放行 / N 拒绝)"}
          </Text>
          <Text>[{currentApproval.actionType}] {currentApproval.summary}</Text>
          {currentApproval.payload.command && (
            <Text color="green">$ {currentApproval.payload.command}</Text>
          )}
          {currentApproval.payload.unifiedDiff && (
            <Text color="cyan">{currentApproval.payload.unifiedDiff.slice(0, 800)}</Text>
          )}
        </Box>
      ) : (
        /* 5. 底部交互指令输入框 */
        <Box marginTop={1} paddingX={1}>
          <Text color="cyan">❯ </Text>
          <TextInput
            value={input}
            onChange={setInput}
            onSubmit={handleSubmit}
            placeholder="输入指令并回车 (/model 模型 · /queue 队列 · /claim 认领 · /cancel 取消 · /exit 退出)"
          />
        </Box>
      )}
    </Box>
  );
}

function statusColor(status: DagNodeStatus): string {
  switch (status) {
    case "running":
      return "cyan";
    case "completed":
      return "green";
    case "failed":
      return "red";
    case "waiting_approval":
      return "yellow";
    default:
      return "gray";
  }
}
