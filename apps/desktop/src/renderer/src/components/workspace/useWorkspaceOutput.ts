import { useEffect, useState } from "react";
import { getBridge } from "../../store/app-state";

type Output = { text: string; thinking: string };
type Chunk = { channel: keyof Output | "clear"; chunk: string; offset: number; sequence?: number };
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
    let sequence = -1;
    function apply(item: Chunk) {
      if (item.sequence !== undefined && item.sequence <= sequence) return true;
      const { channel, chunk, offset } = item;
      if (channel === "clear") value = { ...empty };
      else {
        const existing = value[channel];
        if (offset > existing.length) return false;
        const overlap = Math.min(existing.length - offset, chunk.length);
        if (existing.slice(offset, offset + overlap) !== chunk.slice(0, overlap)) return false;
        value[channel] = existing + chunk.slice(overlap);
      }
      if (item.sequence !== undefined) sequence = item.sequence;
      return true;
    }
    async function reload() {
      const revision = ++generation;
      loading = true;
      buffer = [];
      try {
        const snapshot = await bridge.rpc("workspace/liveOutput", { workspaceId, taskId, withSequence: true });
        if (!active || revision !== generation) return;
        value = { text: snapshot.text, thinking: snapshot.thinking };
        sequence = snapshot.sequence ?? -1;
        // Legacy clears have no position relative to the snapshot. Read across a fresh boundary.
        if (buffer.some(item => item.channel === "clear" && (item.sequence === undefined || snapshot.sequence === undefined))) {
          void reload();
          return;
        }
      } catch {
        if (!active || revision !== generation) return;
      }
      loading = false;
      for (const item of buffer) {
        if (!apply(item)) { void reload(); return; }
      }
      buffer = [];
      paint();
    }
    const unsubscribe = bridge.onEvent(event => {
      if (event.type === "daemon_reconnected") {
        if (event.restarted) { sequence = -1; value = { ...empty }; }
        void reload();
        return;
      }
      if (event.type !== "workspace_output" || event.workspaceId !== workspaceId || event.taskId !== taskId) return;
      const { channel, chunk, offset } = event;
      if ((channel !== "text" && channel !== "thinking" && channel !== "clear") || typeof chunk !== "string" || typeof offset !== "number") return;
      const item = { channel, chunk, offset, sequence: typeof event.sequence === "number" ? event.sequence : undefined } as Chunk;
      if (loading) buffer.push(item);
      else if (apply(item)) paint();
      else void reload();
    });
    void reload();
    return () => { active = false; unsubscribe(); cancelAnimationFrame(frame); };
  }, [workspaceId, taskId]);
  return output;
}
