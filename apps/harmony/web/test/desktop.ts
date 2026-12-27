// Browser-only peer for the shared E2EE client. No connections, no device
// access: process an ephemeral handshake and exchange synthetic RPCs in memory.
import { x25519 } from "@noble/curves/ed25519.js";
import {
  decodeCanonicalBase64, deriveSessionKeys, encodeBase64, encodeTranscript,
  frameEnvelope, openFrame, parseFrameEnvelope, sealFrame, type E2eeHello, type E2eeReady
} from "../../../../packages/mobile-shared/src/remote/e2ee";

const reviewMode = (window as { reviewMode?: "allowed" | "readonly" | "stale" }).reviewMode;
const review = {
  taskId: "bot-task", attemptId: "attempt-one", botName: "接口检查助手", round: 2,
  state: "pending", canReview: reviewMode !== "readonly", canFollowUp: true,
  passedChecks: 2, totalChecks: 2, delivery: "task_branch", commitSha: "e912dc3fa60c410da4439ada4ef082a0cfd8c014",
  pullRequest: { repository: "example/demo", pullNumber: 16, headSha: "a".repeat(40) }
};
const reviewTask = {
  id: review.taskId, round: 2, title: "核对接口变更", status: "completed", workspacePath: "/demo/project",
  branchName: "task/isolated-123", worktreeState: "active", isolation: "worktree", prompt: "检查响应结构",
  createdAt: Date.now(), updatedAt: Date.now()
};

const hostSecret = crypto.getRandomValues(new Uint8Array(32));
const desktopPublicKey = x25519.getPublicKey(hostSecret);
const desktopPublicKeyB64 = encodeBase64(desktopPublicKey);
const terminal = { terminalId: "session", cwd: "/demo/terminal-test", shell: "sh", pid: 1, cols: 80, rows: 24 };
const replies = {
  "terminal.list": { terminals: [terminal] },
  "terminal.attach": { info: terminal, terminalId: terminal.terminalId, snapshot: "只读镜像测试成功" },
  "terminal.detach": { ok: true },
  "task.list": [], "task.start": { taskId: "fixture-task" },
  "project.list": [{ name: "fixture-project", path: "/demo/project" }, { name: "fixture-other", path: "/demo/other" }],
  "approval.list": [], "models.snapshot": {},
  "group.list": [
    { id: "mobile", name: "移动端体验", projectName: "Ocira", memberIds: ["design", "product", "dev"],
      coordinatorBotId: "product", updatedAt: Date.now() },
    { id: "docs", name: "文档协作", projectName: "Docs", memberIds: ["writer", "product"], updatedAt: Date.now() - 2400000 }
  ],
  "bot.list": [
    { id: "design", name: "设计师", avatar: "sparkles", enabled: true }, { id: "product", name: "产品经理", avatar: "rabbit-3d", enabled: true },
    { id: "dev", name: "工程师", avatar: "🛠️", enabled: true }, { id: "writer", name: "技术编辑", avatar: "book", enabled: true }
  ],
  "group.messages": { messages: [
    { id: 1, sender: "user", botId: null, kind: "text", content: "登录页在小屏上表现怎么样？", createdAt: Date.now() - 60000 },
    { id: 2, sender: "bot", botId: "design", kind: "text", content: "在 320 像素宽的屏幕上，登录按钮和协议链接都可以直接看到。", createdAt: Date.now() - 40000 },
    { id: 3, sender: "bot", botId: "product", kind: "text", content: "再看一下键盘弹起时，验证码输入框会不会被遮住。", createdAt: Date.now() - 20000 }
  ].map(message => ({ ...message, groupId: "mobile", taskId: null, meta: null })) },
  "group.gate.list": { gates: [] },
  "group.send": { dispatches: [{ status: "dispatched" }] },
  "group.members": [{ botId: "dev", status: "running" }],
  "computer.remoteScreenshot": {
    width: 800, height: 600, logicalWidth: 400, logicalHeight: 300,
    dataUrl: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="teal"/></svg>')
  },
  "computer.remoteClick": { executed: true }
};
const rpc: unknown[] = [];
Object.assign(window, {
  mockPairing: { hostPublicKeyB64: desktopPublicKeyB64, hostId: "host", pairingId: "pair", clientToken: "mock", hostName: "测试电脑", platform: "mock" },
  mockRpc: rpc,
  mockLink: "https://relay.hwxzi.top/v1/remote/pair?code=TEST#pk=" + desktopPublicKeyB64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
});

class Peer {
  bufferedAmount = 0;
  keys?: ReturnType<typeof deriveSessionKeys>;
  input = 0n;
  output = 0n;
  onopen?: () => void;
  onclose?: (e: CloseEvent) => void;
  onmessage?: (e: MessageEvent) => void;

  constructor() {
    queueMicrotask(() => {
      this.onopen?.();
      this.receive(JSON.stringify({ sys: "peer", online: true }));
    });
  }
  receive(data: string) {
    queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })));
  }
  close() { this.onclose?.(new CloseEvent("close", { code: 1000 })); }
  accept(hello: E2eeHello) {
    const clientNonce = decodeCanonicalBase64(hello.clientNonceB64)!;
    const clientPublicKey = decodeCanonicalBase64(hello.clientPublicKeyB64)!;
    const desktopNonce = crypto.getRandomValues(new Uint8Array(32));
    const ready: E2eeReady = {
      type: "e2ee_ready", v: 2, desktopPublicKeyB64, desktopNonceB64: encodeBase64(desktopNonce),
      clientNonceB64: hello.clientNonceB64, selection: { framing: 2, payloadKinds: ["text"] },
      hostProtocolVersion: 2, minClientProtocolVersion: 2, context: hello.context,
      capabilities: ["remote.e2ee.v2", "terminal.mirror.v1", "remote.computer.v1",
        "remote.groups.read.v1", "remote.groups.send.v1", ...(reviewMode ? ["remote.task-review.v1", "remote.tasks.snapshot.v1"] : [])]
    };
    const transcript = encodeTranscript({ hello, ready, clientPublicKey, clientNonce, desktopPublicKey, desktopNonce });
    this.keys = deriveSessionKeys({
      sharedSecret: x25519.getSharedSecret(hostSecret, clientPublicKey), transcript, clientNonce, desktopNonce
    });
    this.receive(JSON.stringify(ready));
  }
  send(raw: string) {
    const envelope = JSON.parse(raw);
    if (!this.keys) return this.accept(envelope);
    const { sessionId, mobileToDesktopKey, desktopToMobileKey, transcriptHash } = this.keys;
    const plaintext = openFrame({
      key: mobileToDesktopKey, sessionId, direction: "mobile-to-desktop", payloadKind: "text",
      expectedCounter: this.input++, frame: parseFrameEnvelope(envelope)!
    });
    if (!plaintext) throw new Error("Invalid E2EE frame");
    const request = JSON.parse(new TextDecoder().decode(plaintext));
    let result;
    if (request.type === "e2ee_auth") {
      if (request.pairingId !== "pair" || request.transcriptHashB64 !== encodeBase64(transcriptHash)) throw new Error("Invalid pairing");
      result = { type: "e2ee_authenticated", v: 2, transcriptHashB64: request.transcriptHashB64 };
    } else {
      rpc.push(request);
      let value: unknown = replies[request.method as keyof typeof replies] ?? {};
      if (reviewMode) {
        if (request.method === "task.list") {
          const { archived, includeBotReview, acceptRowDelta, afterSnapshotId } = request.params;
          const rows = archived ? [] : [{ ...reviewTask, ...(includeBotReview && { botReview: review }) }];
          const snapshotId = archived ? "archive" : `active-${review.state}-${review.canReview}-${review.attemptId}`;
          const change = !afterSnapshotId ? { rows } : afterSnapshotId === snapshotId ? { unchanged: true } :
            { delta: { upserts: rows, removes: [] }, order: rows.map(row => row.id) };
          value = acceptRowDelta ? { snapshotId, serverTime: Date.now(), ...change } : rows;
        } else if (request.method === "task.events") {
          const { taskId, round } = review;
          value = { events: [
            { seq: 1, taskId, event: { type: "task.follow_up", taskId, round, prompt: "补充边界用例" } },
            { seq: 2, taskId, event: { type: "dag.node_update", taskId, round, nodeId: "r2_step_1",
              title: "核对响应结构", status: "completed", chunkKind: "text", outputChunk: "已补充空列表和缺失字段的用例，两个用例均通过。" } },
            { seq: 3, taskId, event: { type: "task.finished", taskId, round, status: "completed" } }
          ] };
        } else if (request.method === "task.reviewBotResult") {
          review.state = request.params.decision;
          value = { ...review, decidedAt: Date.now() };
        } else if (request.method === "job.list") value = [];
        Object.assign(window, { updateMockReview: (state: string) => {
          if (state === "offline") return this.receive(JSON.stringify({ sys: "peer", online: false }));
          if (state === "revoked") {
            review.canReview = false;
            return this.notify({ method: "daemon.event", params: { type: "remote.rows_changed", changedIds: [], removedIds: [] } });
          }
          if (state === "new-return") {
            review.attemptId = "attempt-two";
            reviewTask.round = ++review.round;
            review.state = "returned";
          } else review.state = state;
          this.notify({ method: "daemon.event", params: { type: "bot.run.updated", taskId: review.taskId } });
        } });
      }
      result = { id: request.id, result: value };
    }
    this.notify(result);
  }
  notify(result: unknown) {
    const { sessionId, desktopToMobileKey } = this.keys!;
    this.receive(frameEnvelope(sealFrame({
      key: desktopToMobileKey, sessionId, direction: "desktop-to-mobile", payloadKind: "text",
      counter: this.output++, payload: new TextEncoder().encode(JSON.stringify(result))
    })));
  }
}

Object.assign(window, { WebSocket: Peer });
