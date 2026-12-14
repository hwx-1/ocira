import { useEffect, useRef, useState } from "react";

/** 打字机节奏：比 60fps rAF 慢得多，避免每个 pane 每帧重解析一遍 Markdown */
const TICK_MS = 80;
/** 积压过多时直接对齐，避免长时间落后于真实输出 */
const MAX_REVEAL_LAG = 600;

/** 流式输出平滑打字机揭示 */
export function useTypewriter(text: string, animate: boolean) {
  const [shown, setShown] = useState(() => (animate ? "" : text));
  const textRef = useRef(text);
  const shownRef = useRef(shown);
  textRef.current = text;
  shownRef.current = shown;

  useEffect(() => {
    // 停止动画：直接展示完整内容，并清理定时器（不再像 rAF 那样常驻空转）
    if (!animate) {
      if (shownRef.current !== text) {
        shownRef.current = text;
        setShown(text);
      }
      return;
    }
    // 内容被整体替换（重新生成 / 历史回填）：直接对齐，避免逐字回退
    if (!text.startsWith(shownRef.current)) {
      shownRef.current = text;
      setShown(text);
    }
    // 已追上：等下一次 text 变化时再启动，不保留空转定时器
    if (shownRef.current.length >= text.length) return;
    const tick = (): boolean => {
      const target = textRef.current;
      const cur = shownRef.current;
      if (!target.startsWith(cur)) {
        shownRef.current = target;
        setShown(target);
        return true;
      }
      if (cur.length >= target.length) return true;
      const lag = target.length - cur.length;
      const step = lag > MAX_REVEAL_LAG ? lag : Math.max(1, Math.ceil(lag / 2));
      const next = target.slice(0, cur.length + step);
      shownRef.current = next;
      setShown(next);
      return next.length >= target.length;
    };
    const timer = window.setInterval(() => {
      if (tick()) window.clearInterval(timer);
    }, TICK_MS);
    if (tick()) window.clearInterval(timer);
    return () => window.clearInterval(timer);
  }, [animate, text]);

  return animate ? shown : text;
}
