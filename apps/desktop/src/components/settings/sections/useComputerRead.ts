import { useCallback, useEffect, useRef, useState } from "react";
import { daemonRpc } from "../../../lib/daemon-rpc";

type Method = "computer.permissions" | "computer.listApps" | "computer.sessionStatus";

/** Invalidate on disconnect, tab change or a later refresh. A failed refresh
 * cannot leave an old permission result on screen as if it were current. */
export function useComputerRead<T>(method: Method, enabled: boolean) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    const id = ++version.current;
    setLoading(true);
    setError("");
    try {
      const result = await daemonRpc.request<T>(method, {});
      if (id === version.current) setData(result);
    } catch (e) {
      if (id !== version.current) return;
      setData(undefined);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === version.current) setLoading(false);
    }
  }, [enabled, method]);
  useEffect(() => {
    if (enabled) void refresh();
    else { setData(undefined); setError(""); setLoading(false); }
    return () => { version.current++; };
  }, [enabled, refresh]);
  return { data: enabled ? data : undefined, loading, error, refresh };
}
