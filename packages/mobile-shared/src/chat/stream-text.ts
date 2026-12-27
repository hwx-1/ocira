/**
 * 流式思考标签解析与打字机步进工具（纯函数，无平台依赖）。
 */

export interface SplitThinkResult {
  thinking: string;
  content: string;
  /** 当前是否正处于未闭合的 <think> 标签中 */
  inThinkTag: boolean;
}

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

/** 检查 text 末尾是否是 tag 的非空真前缀（流式半截标签） */
function trailingPartialTagLength(text: string, tag: string): number {
  const maxCheck = Math.min(text.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (text.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

/**
 * 将包含 `<think>...</think>` 的流式或历史文本拆分为思考过程与正式回答。
 * 对半截标签（如末尾 `<thi` 或 `</thi`）做防闪烁隐藏处理。
 */
export function splitThinkContent(raw: string): SplitThinkResult {
  if (!raw) return { thinking: "", content: "", inThinkTag: false };

  let cursor = 0;
  let thinking = "";
  let content = "";
  let inThink = false;

  while (cursor < raw.length) {
    if (!inThink) {
      const openIdx = raw.indexOf(OPEN_TAG, cursor);
      if (openIdx === -1) {
        const rest = raw.slice(cursor);
        const partial = trailingPartialTagLength(rest, OPEN_TAG);
        content += partial > 0 ? rest.slice(0, rest.length - partial) : rest;
        break;
      }
      content += raw.slice(cursor, openIdx);
      cursor = openIdx + OPEN_TAG.length;
      inThink = true;
    } else {
      const closeIdx = raw.indexOf(CLOSE_TAG, cursor);
      if (closeIdx === -1) {
        const rest = raw.slice(cursor);
        const partial = trailingPartialTagLength(rest, CLOSE_TAG);
        thinking += partial > 0 ? rest.slice(0, rest.length - partial) : rest;
        break;
      }
      thinking += raw.slice(cursor, closeIdx);
      cursor = closeIdx + CLOSE_TAG.length;
      inThink = false;
    }
  }

  return {
    thinking: thinking.trim(),
    content: content.replace(/^\s*\n/, ""),
    inThinkTag: inThink
  };
}

/**
 * 自适应打字机步进：根据待输出积压长度动态决定本次吐字数，
 * 既保持丝滑逐字输出观感，又能在突发大包时快速追上，且不截断 UTF-16 代理对（Emoji）。
 */
export function takeTypewriterStep(backlog: string): { chunk: string; rest: string } {
  const len = backlog.length;
  if (len === 0) return { chunk: "", rest: "" };

  let take: number;
  if (len <= 8) take = 1;
  else if (len <= 24) take = 2;
  else if (len <= 60) take = 4;
  else if (len <= 160) take = 8;
  else take = Math.ceil(len / 14);

  if (take > len) take = len;

  // 避免把 UTF-16 高代理项（如 Emoji 前半截）拆开
  const lastCode = backlog.charCodeAt(take - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && take < len) {
    take += 1;
  }

  return {
    chunk: backlog.slice(0, take),
    rest: backlog.slice(take)
  };
}
