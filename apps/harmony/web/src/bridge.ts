type NativeBridge = {
  invoke: (request: string) => void;
  chunk: (id: string, piece: string, last: boolean) => void;
};

declare global {
  interface Window {
    ociraNative?: NativeBridge;
    __ociraResolve: (id: string, ok: boolean, payload: unknown) => void;
    __ociraEvent: (name: string, payload: unknown) => void;
  }
}

const pending = new Map<string, (ok: boolean, payload: unknown) => void>();
const events = new Map<string, Set<(value: unknown) => void>>();
const PIECE = 49_152;
let serial = 0;
// IDs cannot be reused after the Web component has been reloaded.
const prefix = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");
export const id = () => prefix + "-" + (++serial);

window.__ociraResolve = (key, ok, payload) => pending.get(key)?.(ok, payload);
window.__ociraEvent = (name, payload) => {
  for (const listener of [...(events.get(name) ?? [])]) listener(payload);
};

export function listen<T>(name: string, listener: (event: T) => void) {
  const all = events.get(name) ?? new Set();
  events.set(name, all);
  const receive = (value: unknown) => listener(value as T);
  all.add(receive);
  return () => {
    all.delete(receive);
    if (!all.size) events.delete(name);
  };
}

export function invoke<T = void>(
  method: string, params: Record<string, unknown> = {}, timeout = 30_000, signal?: AbortSignal | null
): Promise<T> {
  return new Promise((resolve, reject) => {
    const bridge = window.ociraNative;
    if (!bridge) return reject(new Error("未连接鸿蒙系统服务，请重新启动 Ocira"));
    const key = id();
    const abort = () => settle(false, new DOMException("已取消", "AbortError"));
    function settle(ok: boolean, value: unknown) {
      if (!pending.delete(key)) return;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (ok) resolve(value as T);
      else reject(value instanceof Error ? value : new Error(String(value || "系统操作失败")));
    }
    const timer = setTimeout(() => settle(false, "系统操作超时，请重试"), timeout);
    pending.set(key, settle);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const raw = JSON.stringify({ id: key, method, params });
      if (raw.length <= PIECE) {
        bridge.invoke(raw);
      } else {
        // The proxy converts each string to UTF-8 independently. Never split
        // between surrogate pairs, even in text mixed with a large attachment.
        for (let start = 0; start < raw.length;) {
          let end = Math.min(start + PIECE, raw.length);
          if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1])) end--;
          bridge.chunk(key, raw.slice(start, end), end === raw.length);
          start = end;
        }
      }
    } catch (err) {
      settle(false, err);
    }
  });
}
