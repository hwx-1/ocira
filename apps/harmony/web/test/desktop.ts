// Browser-only peer for the shared E2EE client. No connections, no device
// access: process an ephemeral handshake and exchange synthetic RPCs in memory.
import { x25519 } from "@noble/curves/ed25519.js";
import {
  decodeCanonicalBase64, deriveSessionKeys, encodeBase64, encodeTranscript,
  frameEnvelope, openFrame, parseFrameEnvelope, sealFrame, type E2eeHello, type E2eeReady
} from "../../../mobile/src/lib/e2ee";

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
      capabilities: ["remote.e2ee.v2", "terminal.mirror.v1", "remote.computer.v1"]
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
      result = { id: request.id, result: replies[request.method as keyof typeof replies] ?? {} };
    }
    this.receive(frameEnvelope(sealFrame({
      key: desktopToMobileKey, sessionId, direction: "desktop-to-mobile", payloadKind: "text",
      counter: this.output++, payload: new TextEncoder().encode(JSON.stringify(result))
    })));
  }
}

Object.assign(window, { WebSocket: Peer });
