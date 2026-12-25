/**
 * 模型通道连接类错误（网络抖动 / 上游重置 / 代理断开）：不是代码缺陷。
 * 典型来源：fetch 在流式响应中途被对端 reset（ECONNRESET）、连接超时、DNS 抖动。
 * 用途：①节点失败时给出「可直接继续续跑」的提示而非代码修复；②禁止为这类错误派发代码修复节点。
 */
export function isTransientModelLinkError(detail: string): boolean {
  return /(ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CLOSED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|socket hang up|other side closed|fetch failed|network error|net::ERR_|stream (?:closed|aborted))/i.test(
    detail
  );
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("任务已被用户取消", "AbortError");
  }
}
