import { useEffect, useState } from "react";
import { getBridge } from "../../store/app-state";

type Output = { text: string; thinking: string };
type Chunk = { channel: keyof Output | "clear"; chunk: string; offset: number };
const empty = { text: "", thinking: "" };

export function useWorkspaceOutput(workspaceId: string, taskId: string) {
  const [output, setOutput] = useState(empty);
  useEffect(() => {
    const bridge = getBridge();
    let active = true;
    let loading = false;
    let generation = 0;
    let frame = 0;
    let value = { ...empty };
    let buffer: Chunk[] = [];
    function paint() {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (active) setOutput({ ...value }); });
    }
    function apply({ channel, chunk, offset }: Chunk) {
      if (channel === "clear") value = { ...empty };
      else if (offset <= value[channel].length) value[channel] = value[channel].slice(0, offset) + chunk;
      else return false;
      return true;
    }
    async function reload() {
      const revision = ++generation;
      loading = true;
      buffer = [];
      try {
        const snapshot = await bridge.rpc("workspace/liveOutput", { workspaceId, taskId });
        if (!active || revision !== generation) return;
        value = snapshot;
      } catch {
        if (!active || revision !== generation) return;
        value = { ...empty };
      }
      loading = false;
      for (const item of buffer) apply(item);
      buffer = [];
      paint();
    }
    const unsubscribe = bridge.onEvent(event => {
      if (event.type === "daemon_reconnected") { void reload(); return; }
      if (event.type !== "workspace_output" || event.workspaceId !== workspaceId || event.taskId !== taskId) return;
      const { channel, chunk, offset } = event;
      if ((channel !== "text" && channel !== "thinking" && channel !== "clear") || typeof chunk !== "string" || typeof offset !== "number") return;
      const item = { channel, chunk, offset } as Chunk;
      if (loading) buffer.push(item);
      else if (apply(item)) paint();
      else void reload();
    });
    void reload();
    return () => { active = false; unsubscribe(); cancelAnimationFrame(frame); };
  }, [workspaceId, taskId]);
  return output;
}
