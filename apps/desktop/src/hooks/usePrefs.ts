import { useCallback, useEffect, useState } from "react";
import { applyPrefs, loadPrefs, notifyPrefsChanged, savePrefs, type DesktopPrefs } from "../lib/prefs";

/** 本机设备级偏好：读取 / 更新（保存 + 立即生效 + 广播） */
export function usePrefs() {
  const [prefs, setPrefs] = useState<DesktopPrefs>(() => loadPrefs());

  useEffect(() => {
    const onChange = () => setPrefs(loadPrefs());
    window.addEventListener("myagent:prefs-changed", onChange);
    return () => window.removeEventListener("myagent:prefs-changed", onChange);
  }, []);

  const update = useCallback((patch: Partial<DesktopPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePrefs(next);
      applyPrefs(next);
      notifyPrefsChanged();
      return next;
    });
  }, []);

  return { prefs, update };
}
