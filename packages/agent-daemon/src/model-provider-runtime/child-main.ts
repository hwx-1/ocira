import { upstreamRequest } from "./upstream.js";
import {
  MODEL_PROVIDER_PROTOCOL_VERSION,
  type ProviderErrorCode,
  type ProviderStreamEvent
} from "./protocol.js";

interface Frame {
  protocol?: number;
  id?: string | number;
  method?: string;
  params?: any;
  result?: unknown;
  event?: unknown;
  error?: { code?: ProviderErrorCode; message?: string; data?: unknown };
}

interface ActiveCall {
  cancel: () => void;
}

/**
 * 上游流仅关联当前宿主请求。没有通用 HTTP、文件或其他宿主能力。
 */
export function createProviderMain(handler: {
  listModels: () => Promise<unknown>;
  configure?: (config: unknown) => Promise<void> | void;
  probe?: () => Promise<unknown>;
  generate: (params: any, emit: (event: ProviderStreamEvent) => void, signal: AbortSignal) => Promise<unknown>;
  shutdown?: () => Promise<void> | void;
  /** 可选诊断/扩展方法；仍只能通过 callDaemon 请求宿主，而宿主默认拒绝所有反向能力。 */
  handle?: (method: string, params: unknown, callDaemon: (method: string, params?: unknown) => Promise<unknown>) => Promise<unknown>;
}): void {
  let buffer = "";
  let shuttingDown = false;
  const active = new Map<string, ActiveCall>();
  const hostPending = new Map<string | number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  function send(frame: Frame): void {
    if (shuttingDown && frame.method !== undefined) return;
    process.stdout.write(`${JSON.stringify({ protocol: MODEL_PROVIDER_PROTOCOL_VERSION, ...frame })}\n`);
  }

  function respond(id: string | number, result?: unknown, error?: Frame["error"]): void {
    send({ id, result, error });
  }

  function callDaemon(method: string, params?: unknown): Promise<unknown> {
    const id = `child-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      hostPending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }

  const streams = new Map<string, (frame: Frame) => void>();
  function upstream(parentId: string | number) {
    const id = "stream-" + crypto.randomUUID();
    return new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      streams.set(id, frame => {
        if (frame.error) {
          streams.delete(id);
          const error = new Error(frame.error.message);
          if (controller) controller.error(error); else reject(error);
        } else if (frame.event) {
          const { status, retryAfter, data } = frame.event as { status?: number; retryAfter?: string; data?: string };
          if (status) {
            const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
            resolve(new Response(body, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} }));
          } else if (data) controller?.enqueue(Buffer.from(data, "base64"));
        } else {
          streams.delete(id);
          controller?.close();
        }
      });
      send({ id, method: "provider.upstream", params: { parentId } });
    });
  }

  function fail(id: string | number, code: ProviderErrorCode, message: string, retryAfterMs?: number): void {
    const data = Number.isFinite(retryAfterMs) ? { retryAfterMs } : undefined;
    respond(id, undefined, { code, message: message.slice(0, 2000), data });
  }

  async function onRequest(frame: Frame): Promise<void> {
    if (frame.protocol !== MODEL_PROVIDER_PROTOCOL_VERSION) {
      if (frame.id !== undefined) fail(frame.id, "PROTOCOL_MISMATCH", "unsupported protocol");
      return;
    }
    if (frame.method === undefined) {
      if (frame.id !== undefined) {
        const stream = streams.get(String(frame.id));
        if (stream) return stream(frame);
        const pending = hostPending.get(frame.id);
        if (!pending) return;
        hostPending.delete(frame.id);
        if (frame.error) pending.reject(new Error(`${frame.error.code}: ${frame.error.message}`));
        else pending.resolve(frame.result);
      }
      return;
    }
    if (frame.id === undefined) return;
    const id = frame.id;
    return upstreamRequest.run(() => upstream(id), () => handle(frame, id));
  }

  async function handle(frame: Frame, id: string | number) {
    try {
      switch (frame.method) {
        case "provider.hello":
          if (frame.params?.providerId !== process.env.MYAGENT_PROVIDER_ID && process.env.MYAGENT_PROVIDER_ID) {
            fail(id, "UNAUTHORIZED", "provider identity mismatch");
            return;
          }
          respond(id, { ok: true, protocol: MODEL_PROVIDER_PROTOCOL_VERSION });
          return;
        case "provider.configure":
          await handler.configure?.(frame.params);
          respond(id, { ok: true });
          return;
        case "provider.probe":
          respond(id, await handler.probe?.() ?? { ok: true, latencyMs: 0 });
          return;
        case "models.list":
          respond(id, { models: await handler.listModels() });
          return;
        case "generate.cancel": {
          const requestId = String(frame.params?.requestId ?? "");
          const call = active.get(requestId);
          if (!call) respond(id, { cancelled: false });
          else {
            call.cancel();
            respond(id, { cancelled: true });
          }
          return;
        }
        case "generate.stream": {
          const params = frame.params;
          const requestId = String(params?.requestId ?? "");
          if (!requestId || active.has(requestId)) {
            fail(id, "INVALID_PARAMS", "missing or duplicate requestId");
            return;
          }
          const controller = new AbortController();
          active.set(requestId, { cancel: () => controller.abort() });
          const emit = (event: ProviderStreamEvent) => {
            if (!controller.signal.aborted) send({ id, event });
          };
          try {
            const result = await handler.generate(params, emit, controller.signal);
            if (controller.signal.aborted) fail(id, "CANCELLED", "generation cancelled");
            else respond(id, result);
          } catch (error) {
            if (controller.signal.aborted) fail(id, "CANCELLED", "generation cancelled");
            else {
              const candidate = error as { code?: ProviderErrorCode; message?: string; retryAfterMs?: number };
              fail(id, candidate?.code ?? "UPSTREAM_ERROR", candidate?.message ?? String(error), candidate?.retryAfterMs);
            }
          } finally {
            active.delete(requestId);
          }
          return;
        }
        case "provider.shutdown":
          respond(id, { ok: true });
          shuttingDown = true;
          for (const call of active.values()) call.cancel();
          await handler.shutdown?.();
          setTimeout(() => process.exit(0), 20);
          return;
        default:
          if (handler.handle) {
            respond(id, await handler.handle(frame.method!, frame.params, callDaemon));
            return;
          }
          // 明确拒绝宿主之外的方法；Provider 不能伪装成 Daemon 能力代理。
          fail(id, "UNKNOWN_METHOD", `unknown provider method: ${frame.method}`);
      }
    } catch (error) {
      fail(id, "INTERNAL_ERROR", error instanceof Error ? error.message : String(error));
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 8 * 1024 * 1024) {
      buffer = "";
      process.stderr.write("[provider] input frame too large\n");
      process.exit(2);
    }
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          void onRequest(JSON.parse(line) as Frame);
        } catch {
          process.stderr.write("[provider] invalid JSON frame\n");
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("uncaughtException", (error) => {
    process.stderr.write(`[provider] uncaught: ${error.message.slice(0, 500)}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", () => process.exit(1));
}
