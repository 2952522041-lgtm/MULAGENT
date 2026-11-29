import type {
  UnifiedAgentEvent
} from "@simflow/protocol";
import type { SetAppState, ChatTurnMessage, ToolCallEntry } from "./app-state";

const MAX_LOG_LINES = 500;
const MAX_TOOL_CALLS_PER_NODE = 80;
function summarizeToolArgs(args: Record<string, unknown>): string {
  if (typeof args.command === "string") return args.command.slice(0, 120);
  if (typeof args.path === "string") return args.path;
  if (Array.isArray(args.files)) return args.files.slice(0, 3).join(", ");
  const text = JSON.stringify(args);
  return text === "{}" ? "" : text.slice(0, 120);
}

export function createStreamBuffer(set: SetAppState) {
  let frameHandle: number | ReturnType<typeof setTimeout> | undefined;
  let logSeq = 1;

  type BufferedStreamItem =
    | { channel: "agent"; runId: string; generation: number; nodeId: string; event: UnifiedAgentEvent }
    | { channel: "clarification"; runId: string; nodeId: string; turnId: string; event: UnifiedAgentEvent }
    | { channel: "log"; runId: string; source: "sim" | "check"; stream: "stdout" | "stderr"; nodeId?: string; chunk: string };

  const pendingStreamItems: BufferedStreamItem[] = [];

  const scheduleFrameFlush = () => {
    if (frameHandle !== undefined) return;
    const flush = () => {
      frameHandle = undefined;
      const batch = pendingStreamItems.splice(0);
      if (batch.length === 0) return;
      set((state) => {
        let nextPrivate = state.privateStreams;
        let nextClarifying = state.clarifyingNodes;
        let nextToolCalls = state.toolCalls;
        let nextLogs = state.simLogs;
        let nextRuntime = state.nodeRuntime;

        for (const item of batch) {
          if (item.runId !== state.activeRunId) continue;

          if (item.channel === "log") {
            const lines = item.chunk.replace(/\r\n/g, "\n").split("\n").filter((l) => l.length > 0);
            if (lines.length === 0) continue;
            if (nextLogs === state.simLogs) nextLogs = [...state.simLogs];
            const now = Date.now();
            for (const line of lines) {
              nextLogs.push({
                id: logSeq++,
                source: item.source,
                stream: item.stream,
                nodeId: item.nodeId,
                text: line,
                ts: now,
              });
            }
            if (nextLogs.length > MAX_LOG_LINES) {
              nextLogs = nextLogs.slice(-MAX_LOG_LINES);
            }
            continue;
          }

          if (item.channel === "agent" && item.generation !== state.generation) continue;
          const ev = item.event;
          if (!ev) continue;

          if (ev.type === "tool_call_start") {
            if (nextToolCalls === state.toolCalls) nextToolCalls = { ...state.toolCalls };
            const list = [...(nextToolCalls[item.nodeId] ?? [])];
            const entry: ToolCallEntry = {
              callId: ev.callId || `call_${Date.now()}_${list.length}`,
              turnId: ev.turnId,
              toolName: ev.toolName,
              argsSummary: summarizeToolArgs(ev.args ?? {}),
              status: "running",
              startedAt: Date.now(),
            };
            list.push(entry);
            nextToolCalls[item.nodeId] = list.slice(-MAX_TOOL_CALLS_PER_NODE);
            if (nextRuntime === state.nodeRuntime) nextRuntime = { ...state.nodeRuntime };
            nextRuntime[item.nodeId] = { status: "tooling", shortSummary: `工具：${ev.toolName}` };
            continue;
          }

          if (ev.type === "tool_call_end") {
            if (nextToolCalls === state.toolCalls) nextToolCalls = { ...state.toolCalls };
            const list = [...(nextToolCalls[item.nodeId] ?? [])];
            const idx = list.findIndex((t) => t.callId === ev.callId);
            if (idx !== -1) {
              const prev = list[idx]!;
              list[idx] = {
                ...prev,
                status: ev.ok ? "ok" : "error",
                durationMs: Math.max(0, Date.now() - prev.startedAt),
                outputSummary: ev.outputSummary || prev.outputSummary,
              };
            } else {
              list.push({
                callId: ev.callId || `call_${Date.now()}`,
                turnId: ev.turnId,
                toolName: ev.outputSummary || "tool",
                argsSummary: "",
                status: ev.ok ? "ok" : "error",
                startedAt: Date.now(),
                durationMs: 0,
                outputSummary: ev.outputSummary,
              });
            }
            nextToolCalls[item.nodeId] = list.slice(-MAX_TOOL_CALLS_PER_NODE);
            continue;
          }

          if (item.channel === "clarification") {
            if (ev.type !== "text_delta" && ev.type !== "thinking_delta") continue;
            const prior = nextClarifying[item.nodeId];
            if (!prior || prior.turnId !== item.turnId) continue;
            if (nextClarifying === state.clarifyingNodes) nextClarifying = { ...state.clarifyingNodes };
            nextClarifying[item.nodeId] =
              ev.type === "text_delta"
                ? { ...prior, text: prior.text + ev.text }
                : { ...prior, thinking: prior.thinking + ev.text };
            continue;
          }

          // channel === "agent"
          if (ev.type !== "text_delta" && ev.type !== "thinking_delta") continue;
          if (nextPrivate === state.privateStreams) nextPrivate = { ...state.privateStreams };
          const list = [...(nextPrivate[item.nodeId] ?? [])];
          const index = list.findIndex((message) => message.id === ev.turnId);
          const prior: ChatTurnMessage = list[index] ?? { id: ev.turnId, role: "assistant", content: "" };
          const updated =
            ev.type === "text_delta"
              ? { ...prior, content: prior.content + ev.text }
              : { ...prior, thinking: (prior.thinking ?? "") + ev.text };
          if (index === -1) list.push(updated);
          else list[index] = updated;
          nextPrivate[item.nodeId] = list;
        }

        return {
          privateStreams: nextPrivate,
          clarifyingNodes: nextClarifying,
          toolCalls: nextToolCalls,
          simLogs: nextLogs,
          nodeRuntime: nextRuntime,
        };
      });
    };

    if (typeof requestAnimationFrame === "function") {
      frameHandle = requestAnimationFrame(flush);
    } else {
      frameHandle = setTimeout(flush, 16);
    }
  };

  return {
    push(item: BufferedStreamItem) { pendingStreamItems.push(item); scheduleFrameFlush(); },
    dispose() {
      if (frameHandle !== undefined) {
        if (typeof cancelAnimationFrame === "function" && typeof frameHandle === "number") {
          cancelAnimationFrame(frameHandle);
        } else {
          clearTimeout(frameHandle as ReturnType<typeof setTimeout>);
        }
      }
      frameHandle = undefined;
      pendingStreamItems.length = 0;
    },
  };
}
