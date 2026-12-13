import { useEffect, useRef, useState } from "react";

/** 流式输出平滑打字机揭示 */
export function useTypewriter(text: string, animate: boolean) {
  const [shown, setShown] = useState(() => (animate ? "" : text));
  const textRef = useRef(text);
  const shownRef = useRef(shown);
  textRef.current = text;
  shownRef.current = shown;

  useEffect(() => {
    if (!animate) {
      setShown(text);
      return;
    }
    let frame = 0;
    const step = () => {
      const target = textRef.current;
      const cur = shownRef.current;
      if (cur.length < target.length) {
        const lag = target.length - cur.length;
        const nextLen = Math.min(target.length, cur.length + Math.max(1, Math.ceil(lag / 4)));
        const next = target.slice(0, nextLen);
        shownRef.current = next;
        setShown(next);
      } else if (cur !== target) {
        shownRef.current = target;
        setShown(target);
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [animate]);

  return animate ? shown : text;
}
