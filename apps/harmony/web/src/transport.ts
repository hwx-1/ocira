import { id, invoke, listen } from "./bridge";

// Preserve data: reads used by the shared file picker. No credentialed HTTP
// request goes through rawfile CORS or a remotely controlled browser origin.
const localFetch = globalThis.fetch.bind(globalThis);
interface HeadersResult { status: number; headers: Record<string, string> }
interface Chunk { requestId: string; base64: string }
interface End { requestId: string; error?: string }

export async function fetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (url.startsWith("data:")) return localFetch(url, init);
  if (new URL(url).protocol !== "https:" || (init.body != null && typeof init.body !== "string")) {
    throw new TypeError("仅支持 HTTPS 服务器及文本请求");
  }
  const requestId = id();
  const { signal } = init;
  const aborted = () => new DOMException("已取消", "AbortError");
  if (signal?.aborted) throw aborted();

  let controller: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let credits = 0;
  function ack() {
    if (!closed && credits && (controller.desiredSize ?? 0) > 0) {
      credits--;
      void invoke("http.ack", { requestId }).catch(cancel);
    }
  }
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull: ack,
    cancel() { cancel(); }
  });
  function finish(error?: Error) {
    if (closed) return;
    closed = true;
    offData();
    offEnd();
    signal?.removeEventListener("abort", onAbort);
    if (error) controller.error(error);
    else controller.close();
  }
  function cancel(error?: Error) {
    if (closed) return;
    // A reader.cancel() has already closed the stream.
    finish(error ?? aborted());
    void invoke("http.cancel", { requestId }).catch(() => {});
  }
  const onAbort = () => cancel(aborted());
  const offData = listen<Chunk>("http.data", chunk => {
    if (chunk.requestId !== requestId) return;
    try {
      const binary = atob(chunk.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      controller.enqueue(bytes);
      credits++;
      ack();
    } catch {
      cancel(new Error("响应数据不完整"));
    }
  });
  const offEnd = listen<End>("http.end", event => {
    if (event.requestId === requestId) finish(event.error ? new Error(event.error) : undefined);
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const method = init.method ?? "GET";
    const { status, headers } = await invoke<HeadersResult>("http.start", {
      requestId, url, method, headers: Object.fromEntries(new Headers(init.headers)), body: init.body
    }, 180_000, signal);
    if (signal?.aborted) throw aborted();
    const noBody = [204, 205, 304].includes(status) || method === "HEAD";
    if (noBody) finish();
    return new Response(noBody ? null : stream, { status, headers });
  } catch (error) {
    cancel();
    throw error;
  }
}

const ArkSocket = globalThis.WebSocket;

// Native policy validates the gateway before ArkWeb opens a TLS-verified WSS
// connection. Listen immediately; remote-client must not miss the initial peer.
export class RelaySocket extends EventTarget {
  readyState = 0;
  private socket?: WebSocket;
  private off: () => void;

  constructor(url: string) {
    super();
    if (new URL(url).protocol !== "wss:") throw new TypeError("仅支持 WSS");
    this.off = listen("gateway.changed", () => this.close());
    void invoke<boolean>("ws.validate", { url }).then(valid => {
      if (this.readyState !== 0) return;
      if (valid !== true) throw new Error("远程连接地址无效");
      const ws = this.socket = new ArkSocket(url);
      ws.onopen = () => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      };
      ws.onmessage = event => {
        if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data: event.data }));
      };
      ws.onerror = () => this.dispatchEvent(new Event("error"));
      ws.onclose = e => this.finish(e.code, e.reason);
    }).catch(() => {
      this.dispatchEvent(new Event("error"));
      this.finish(1006, "");
    });
  }

  send(data: string) {
    if (this.readyState !== 1 || !this.socket) throw new DOMException("连接未就绪", "InvalidStateError");
    const bytes = new Blob([data]).size;
    if (bytes > 16 * 1024 * 1024 || this.socket.bufferedAmount + bytes > 32 * 1024 * 1024) {
      throw new Error("发送数据过大或连接繁忙，请稍后重试");
    }
    this.socket.send(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    if (this.socket) this.socket.close(code, reason);
    else this.finish(code, reason);
  }

  private finish(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.off();
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}
