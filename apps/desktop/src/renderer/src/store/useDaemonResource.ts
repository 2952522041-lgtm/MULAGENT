import { useEffect, useReducer, useRef, useState } from "react";
import { getBridge } from "./app-state";

export const errorText = (reason: unknown) =>
  (reason instanceof Error ? reason.message : String(reason)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
    "",
  );

/** One request at a time. Events arriving during a read trigger a trailing refresh. */
export function useDaemonResource<T>(
  key: string | undefined,
  load: () => Promise<T>,
  accepts: (event: Record<string, unknown>) => boolean,
  interval = 0,
  visibleOnly = false,
) {
  const latest = useRef({ load, accepts });
  latest.current = { load, accepts };
  const [state, setState] = useState<{ key: string; value?: T; error?: string }>();
  const [version, refresh] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (!key) return;
    const identity = key;
    let active = true;
    let loading = false;
    let queued = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      timer = undefined;
      if ((interval || visibleOnly) && document.hidden) return;
      if (loading) {
        queued = true;
        return;
      }
      loading = true;
      try {
        const value = await latest.current.load();
        if (active) setState({ key: identity, value });
      } catch (reason) {
        if (active)
          setState((previous) => ({
            key: identity,
            value: previous?.key === identity ? previous.value : undefined,
            error: errorText(reason),
          }));
      } finally {
        loading = false;
        if (active && queued) {
          queued = false;
          schedule();
        }
      }
    }
    function schedule() {
      if ((interval || visibleOnly) && document.hidden) return;
      if (!timer) timer = setTimeout(() => void read(), 90);
    }
    const off = getBridge().onEvent((event) => {
      if (event.type === "daemon_reconnected" || latest.current.accepts(event)) schedule();
    });
    const timerId = interval ? setInterval(schedule, interval) : undefined;
    if (visibleOnly) window.addEventListener("focus", schedule);
    if (interval || visibleOnly) document.addEventListener("visibilitychange", schedule);
    if (!(interval || visibleOnly) || !document.hidden) void read();
    return () => {
      active = false;
      clearTimeout(timer);
      clearInterval(timerId);
      if (visibleOnly) window.removeEventListener("focus", schedule);
      if (interval || visibleOnly) document.removeEventListener("visibilitychange", schedule);
      off();
    };
  }, [key, interval, visibleOnly, version]);
  return { value: state?.key === key ? state?.value : undefined, error: state?.key === key ? state?.error : undefined, refresh };
}
