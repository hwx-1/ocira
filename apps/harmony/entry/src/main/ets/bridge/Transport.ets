import { url, util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';

type Resolve = (id: string, ok: boolean, payload: string, error: string) => void;
type Emit = (name: string, payload: string) => void;

interface RequestParams {
  requestId: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

interface ResponseHead {
  status: number;
  headers: Record<string, string>;
}

interface DataEvent {
  requestId: string;
  base64: string;
}

interface EndEvent {
  requestId: string;
  error: string;
}

const DEFAULT_GATEWAY = 'https://relay.hwxzi.top';
const CHUNK_SIZE = 32 * 1024;
const MAX_UPLOAD = 48 * 1024 * 1024; // Four 8 MiB images plus base64 and JSON.
const MAX_FALLBACK = 8 * 1024 * 1024;
const MAX_REQUESTS = 12;
const ACK_TIMEOUT = 30_000;
const base64 = new util.Base64Helper();

// Settings supplies a normalized URL. Only a literal origin and optional path
// prefix can be a gateway. A QR code, API response or request cannot change it.
function validGateway(value: string): boolean {
  if (typeof value !== 'string' || !value.startsWith('https://') || value.length > 2048 ||
      /[\\\s?#@\x00-\x1f\x7f]|%(?:2f|5c|25|00|0a|0d)/i.test(value)) return false;
  try {
    const parsed = url.URL.parseURL(value);
    return !!parsed.hostname && parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      parsed.origin + parsed.pathname.replace(/\/+$/, '') === value;
  } catch {
    return false;
  }
}

// This is not a general HTTP proxy. Keep the verb and path surface in sync
// with packages/mobile-shared/src/network/cloud-api.ts and src/remote/remote-client.ts.
function validRoute(gateway: string, target: string, method: string): boolean {
  if (typeof target !== 'string' || target.length > 8192 || !target.startsWith(gateway + '/v1/') ||
      /[\\\s#\x00-\x1f\x7f]/.test(target)) return false;
  const suffix = target.slice(gateway.length + 4);
  const path = suffix.split('?')[0];
  if (suffix !== path && (method !== 'GET' ||
      (!path.startsWith('history/') && path !== 'auth/oauth/desktop-poll'))) return false;
  // IDs come from the relay, not from a trusted source. Never let a dot segment
  // or an encoded path separator escape a configured reverse-proxy prefix.
  if (/(^|\/)\.{1,2}(\/|$)|%(?:2e|2f|5c|25|00|0a|0d)/i.test(path)) return false;
  switch (method) {
    case 'GET':
      return path === 'remote/pairings' || /^(auth\/(me|oauth\/(providers|desktop-poll))|ai\/models|billing\/overview|chat\/memories)$/.test(path) ||
        /^history\/(conversations(\/[^/]+\/messages)?|tasks(\/[^/]+\/[^/]+(\/events)?)?)$/.test(path);
    case 'POST':
      return /^(auth\/(email-code\/(send|login)|oauth\/desktop-(start|cancel)|refresh|logout)|ai\/(audio\/transcriptions|chat\/completions)|remote\/pairings\/claim)$/.test(path);
    case 'PATCH':
      return path === 'auth/me' || /^history\/conversations\/[^/]+$/.test(path);
    case 'PUT':
      return path === 'chat/prefs';
    case 'DELETE':
      return /^(chat\/(data|memories(\/[^/]+)?)|history\/conversations\/[^/]+)$/.test(path);
    default:
      return false;
  }
}

function validSocket(gateway: string, target: string): boolean {
  // ArkWeb opens the WebSocket itself after this check. It handles TLS,
  // rejects upgrade redirects and preserves the relay's close codes/frames.
  const base = 'wss://' + gateway.slice(8) + '/v1/remote/ws?role=client&token=';
  return typeof target === 'string' && target.startsWith(base) &&
    /^[A-Za-z0-9_-]{1,512}&protocol=[12]$/.test(target.slice(base.length));
}

function requestHeaders(headers: Record<string, string>): rcp.RequestHeaders {
  // Do not accept Host, cookies, proxy headers or a second credential header.
  const safe: rcp.RequestHeaders = { 'content-type': 'application/json' };
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (typeof value !== 'string' || value.length > 16384) throw new Error('无效请求头');
    switch (key) {
      case 'authorization':
        if (!/^Bearer [A-Za-z0-9._~+\/=\-]+$/.test(value)) throw new Error('无效凭证');
        safe.authorization = value;
        break;
      case 'accept':
        if (value !== 'text/event-stream' && value !== 'application/json') throw new Error('无效响应格式');
        safe.accept = value;
        break;
      case 'content-type':
        if (value !== 'application/json') throw new Error('无效请求格式');
        break;
      default:
        throw new Error('不支持的请求头');
    }
  }
  return safe;
}

function visibleHeaders(headers: rcp.ResponseHeaders): Record<string, string> {
  const visible: Record<string, string> = {};
  const fields = headers as Record<string, string | string[] | undefined>;
  for (const key of Object.keys(fields)) {
    const name = key.toLowerCase();
    if (name !== 'content-type' && name !== 'x-conversation-id') continue;
    const raw = fields[key];
    const value = typeof raw === 'string' ? raw : raw?.[0];
    if (typeof value === 'string' && value.length <= 4096 && !/[\r\n\x00]/.test(value)) {
      visible[name] = value;
    }
  }
  return visible;
}

class HttpTransfer {
  private id: string;
  private requestId: string;
  private resolve: Resolve;
  private emit: Emit;
  private remove: () => void;
  private session?: rcp.Session;
  private sentHead: boolean = false;
  private finished: boolean = false;
  private resume?: () => void;
  private deadline: number = -1;
  private fallback: ArrayBuffer[] = [];
  private fallbackBytes: number = 0;
  private pending: Promise<void> = Promise.resolve();
  private pendingBytes: number = 0;
  private receivedBytes: boolean = false;

  constructor(id: string, requestId: string, resolve: Resolve, emit: Emit, remove: () => void) {
    this.id = id;
    this.requestId = requestId;
    this.resolve = resolve;
    this.emit = emit;
    this.remove = remove;
  }

  private head(status: number, headers: Record<string, string>): void {
    if (this.sentHead || this.finished) return;
    this.sentHead = true;
    const head: ResponseHead = { status: status, headers: headers };
    this.resolve(this.id, true, JSON.stringify(head), '');
  }

  ack(): void {
    const resume = this.resume;
    this.resume = undefined;
    if (resume) {
      clearTimeout(this.deadline);
      resume();
    }
  }

  private async deliver(buffer: ArrayBuffer): Promise<void> {
    // RCP awaits the callback Promise. Allow only one small base64 chunk
    // across the proxy until ReadableStream.pull() gives us another credit.
    for (let start = 0; start < buffer.byteLength && !this.finished; start += CHUNK_SIZE) {
      const size = Math.min(CHUNK_SIZE, buffer.byteLength - start);
      const event: DataEvent = {
        requestId: this.requestId,
        base64: base64.encodeToStringSync(new Uint8Array(buffer, start, size))
      };
      await new Promise<void>((resume: () => void) => {
        this.resume = resume;
        this.deadline = setTimeout(() => this.finish('读取响应超时'), ACK_TIMEOUT);
        this.emit('http.data', JSON.stringify(event));
      });
    }
  }

  private async streamData(bytes: ArrayBuffer): Promise<void> {
    if (this.finished || !bytes.byteLength) return;
    this.receivedBytes = true;
    if (this.sentHead) {
      // Also serialize if a provider invokes a second callback before the
      // first one settles. Do not allow unbounded queued network buffers.
      this.pendingBytes += bytes.byteLength;
      if (this.pendingBytes > MAX_FALLBACK) {
        this.finish('响应读取速度过慢，请稍后重试');
        return;
      }
      this.pending = this.pending.then(() => this.deliver(bytes));
      await this.pending;
      this.pendingBytes -= bytes.byteLength;
      return;
    }
    // Non-SSE chat responses (notably 401 and JSON errors) need the true
    // HTTP status, available in API 18 only when fetch() settles.
    this.fallbackBytes += bytes.byteLength;
    if (this.fallbackBytes > MAX_FALLBACK) {
      this.finish('服务器返回内容过大');
      return;
    }
    this.fallback.push(bytes.slice(0));
  }

  async start(params: RequestParams): Promise<void> {
    try {
      const headers = requestHeaders(params.headers);
      const stream = params.url.endsWith('/v1/ai/chat/completions') && headers.accept === 'text/event-stream';
      const config: rcp.Configuration = {
        security: { remoteValidation: 'system' },
        transfer: {
          autoRedirect: false,
          timeout: { connectMs: 15_000, transferMs: stream ? 1_800_000 : 120_000, inactivityMs: 95_000 }
        }
      };
      if (stream) {
        // Ocira's relay commits text/event-stream only via writeHead(200)
        // after its first valid event. API 18 has no onStatusCodeReceive.
        const handler: rcp.HttpEventsHandler = {
          onHeaderReceive: (raw: rcp.ResponseHeaders) => {
            const visible = visibleHeaders(raw);
            if (/^text\/event-stream(?:\s*;|$)/i.test(visible['content-type'] || '')) {
              this.head(200, visible);
            }
          },
          onDataReceive: (bytes: ArrayBuffer) => this.streamData(bytes)
        };
        config.tracing = { httpEventsHandler: handler };
      }
      const request = new rcp.Request(params.url, params.method, headers, params.body);
      // One session per request: cancellation, cookie state and auth stay
      // isolated even during overlapping logout/refresh/gateway switches.
      const session = rcp.createSession({ requestConfiguration: config });
      this.session = session;
      const response = await session.fetch(request);
      await this.pending;
      if (this.finished) return;
      const status = response.statusCode;
      if ((status >= 300 && status < 400) || (this.sentHead && status !== 200)) {
        this.finish('服务器响应异常，请检查网关地址');
        return;
      }
      this.head(status, visibleHeaders(response.headers));
      if (status !== 204 && status !== 205) {
        for (const bytes of this.fallback) await this.deliver(bytes);
        if (!this.receivedBytes && response.body) await this.deliver(response.body);
      }
      this.finish('');
    } catch {
      // Native network errors can contain full URLs, tokens and request data.
      this.finish('无法连接到服务器，请检查网络或服务器地址');
    }
  }

  finish(error: string): void {
    if (this.finished) return;
    this.finished = true;
    this.remove();
    this.ack();
    this.fallback = [];
    const session = this.session;
    this.session = undefined;
    if (session) {
      if (error) {
        try { session.cancel(); } catch { /* Already stopped. */ }
      }
      try { session.close(); } catch { /* Already closed. */ }
    }
    if (!this.sentHead) {
      this.resolve(this.id, false, 'null', error);
    } else {
      const event: EndEvent = { requestId: this.requestId, error: error };
      this.emit('http.end', JSON.stringify(event));
    }
  }
}

export class Transport {
  private gateway: string = DEFAULT_GATEWAY;
  private active: Map<string, HttpTransfer> = new Map<string, HttpTransfer>();
  private resolve: Resolve;
  private emit: Emit;

  constructor(resolve: Resolve, emit: Emit) {
    this.resolve = resolve;
    this.emit = emit;
  }

  setGateway(value: string): boolean {
    const next = value === '' ? DEFAULT_GATEWAY : value;
    if (!validGateway(next)) return false;
    if (next !== this.gateway) {
      this.gateway = next;
      this.close();
      this.emit('gateway.changed', '{}');
    }
    return true;
  }

  handle(id: string, method: string, params: Object): boolean {
    if (!method.startsWith('http.') && !method.startsWith('ws.')) return false;
    try {
      const input = params as RequestParams;
      if (method === 'ws.validate' && validSocket(this.gateway, input.url)) {
        this.resolve(id, true, 'true', '');
        return true;
      }
      const key = input.requestId;
      if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new Error('无效请求');
      if (method === 'http.ack' || method === 'http.cancel') {
        const active = this.active.get(key);
        if (active && method === 'http.cancel') active.finish('已取消');
        else if (active) active.ack();
        this.resolve(id, true, 'null', '');
        return true;
      }
      if (method !== 'http.start' || this.active.has(key) || this.active.size >= MAX_REQUESTS ||
          !validRoute(this.gateway, input.url, input.method) ||
          (input.body !== undefined && (typeof input.body !== 'string' || input.body.length > MAX_UPLOAD ||
          input.method === 'GET' || input.method === 'DELETE'))) throw new Error('无效请求');
      const transfer = new HttpTransfer(id, key, this.resolve, this.emit, () => {
        this.active.delete(key);
      });
      this.active.set(key, transfer);
      transfer.start(input);
    } catch {
      this.resolve(id, false, 'null', '不支持此网络请求或网关地址');
    }
    return true;
  }

  close(): void {
    this.active.forEach((transfer: HttpTransfer) => transfer.finish('已取消'));
  }
}
