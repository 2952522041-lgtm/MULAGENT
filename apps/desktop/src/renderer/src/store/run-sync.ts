import type { DaemonRunState } from "@simflow/daemon";
import type {
  HandoffEnvelope, RoomMessage, RunEventEnvelope, WorkflowGraphSpec
} from "@simflow/protocol";
import { getBridge, type AppState, type SetAppState } from "./app-state";
function privateHistory(data: DaemonRunState, streamed: AppState["privateStreams"]): AppState["privateStreams"] {
  const history: AppState["privateStreams"] = {};
  const executions = new Map(data.executions.map((execution) => [execution.id, execution]));
  for (const execution of data.executions) {
    const envelope = JSON.parse(execution.input_json) as HandoffEnvelope;
    if (envelope.metadata?.privateMessage === true) {
      (history[execution.node_id] ??= []).push({ id: execution.id, role: "user", content: envelope.summary });
    }
    const turn = data.turns.find((item) => item.execution_id === execution.id);
    if (turn?.response_text) {
      (history[execution.node_id] ??= []).push({
        id: turn.external_turn_id ?? turn.id, role: "assistant", content: turn.response_text,
        thinking: turn.reasoning_summary ?? undefined,
      });
    }
  }
  for (const turn of data.turns.filter(
    (item) =>
      item.prompt_ref === "advisor/private" ||
      item.prompt_ref === "watchdog/private" ||
      item.prompt_ref === "agent/private" ||
      item.prompt_ref === "watchdog/inspect",
  )) {
    const list = (history[turn.node_id] ??= []);
    const isInspect = turn.prompt_ref === "watchdog/inspect";
    list.push({ id: turn.id + "-q", role: isInspect ? "system" : "user", content: turn.prompt_summary ?? "" });
    const pending = ["prepared", "running"].includes(turn.status);
    list.push({
      id: turn.id,
      role: turn.status === "done" ? "assistant" : "system",
      thinking: turn.reasoning_summary ?? undefined,
      content: pending
        ? isInspect
          ? "正在巡检运行中的仿真…"
          : "正在答复…"
        : turn.status === "done"
          ? turn.response_text || (isInspect ? "已完成巡检" : "已完成答复")
          : `${isInspect ? "巡检中断" : "答复中断"}：${turn.response_text ?? "请重新发送问题"}`,
    });
  }
  for (const [nodeId, messages] of Object.entries(streamed)) {
    const latest = data.turns.filter((turn) => turn.node_id === nodeId).at(-1);
    const execution = latest?.execution_id ? executions.get(latest.execution_id) : undefined;
    const activeInspect =
      (latest?.prompt_ref === "watchdog/inspect" || latest?.prompt_ref === "agent/private") &&
      ["prepared", "running"].includes(latest.status);
    if (!activeInspect && (!execution || execution.generation !== data.run.generation || !["running", "waiting"].includes(execution.state))) continue;
    const list = (history[nodeId] ??= []);
    list.push(...messages.filter((message) => !list.some((item) => item.id === message.id)));
  }
  return history;
}

export function createRunSync(set: SetAppState, get: () => AppState, showError: (error: unknown) => void) {
  let requestVersion = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const bufferedEvents = new Map<number, RunEventEnvelope>();
  let replayVersion = 0;
  let replayPending = false;
  const refresh = async (runId = get().activeRunId) => {
    if (!runId) return;
    const request = ++requestVersion;
    const data = await getBridge().rpc("runs/state", { runId });
    if (get().activeRunId !== runId || request !== requestVersion) return;
    if ((data.lastEvent?.seq ?? 0) < get().lastEventSeq) {
      scheduleRefresh();
      return;
    }
    const graph = JSON.parse(data.run.workflow_json) as WorkflowGraphSpec;
    const runtime: AppState["nodeRuntime"] = {};
    const statuses = { ready: "idle", running: "thinking", waiting: "waiting_approval", done: "done", failed: "error", interrupted: "error", cancelled: "idle" } as const;
    const retryableExecutions: Record<string, string> = {};
    for (const execution of data.executions) {
      if (execution.generation !== data.run.generation || JSON.parse(execution.input_json).metadata?.privateMessage === true) continue;
      if (data.run.status !== "exhausted" && (execution.state === "failed" || execution.state === "interrupted")) retryableExecutions[execution.node_id] = execution.id;
      else delete retryableExecutions[execution.node_id];
      const outcome = execution.result_json ? JSON.parse(execution.result_json) as { error?: string; summary?: string } : undefined;
      runtime[execution.node_id] = {
        status: statuses[execution.state],
        shortSummary: outcome?.error ?? outcome?.summary ?? "",
      };
    }
    for (const decision of data.pendingDecisions) {
      if (decision.kind === "breakpoint") {
        const payload = JSON.parse(decision.payload_json) as { targetNodeId: string };
        runtime[payload.targetNodeId] = { status: "waiting_breakpoint", shortSummary: "待放行" };
      } else if (decision.kind === "human_gate") {
        const payload = JSON.parse(decision.payload_json) as { nodeId: string };
        runtime[payload.nodeId] = { status: "waiting_approval", shortSummary: "等待人工审批" };
      } else if (decision.kind === "approval") {
        const payload = JSON.parse(decision.payload_json) as { nodeId?: string };
        if (payload.nodeId) runtime[payload.nodeId] = { status: "waiting_approval", shortSummary: "等待工具审批" };
      }
    }
    const dedicatedWatchdogs = new Set(graph.nodes.filter((node) => node.role === "watchdog").map((node) => node.id));
    const latestInspections = new Map<string, DaemonRunState["turns"][number]>();
    for (const turn of data.turns) {
      if (turn.prompt_ref === "watchdog/inspect" && turn.generation === data.run.generation) {
        latestInspections.set(turn.node_id, turn);
      }
    }
    for (const turn of latestInspections.values()) {
      const currentStatus = runtime[turn.node_id]?.status;
      if (currentStatus === "thinking" || currentStatus === "waiting_approval" || currentStatus === "waiting_breakpoint") continue;
      if (["prepared", "running"].includes(turn.status)) {
        runtime[turn.node_id] = { status: "thinking", shortSummary: turn.prompt_summary || "正在巡检仿真…" };
      } else if (turn.status === "done" && dedicatedWatchdogs.has(turn.node_id)) {
        const aborted = turn.response_text?.includes("已自动终止仿真");
        runtime[turn.node_id] = {
          status: aborted ? "error" : "done",
          shortSummary: aborted ? "已中止异常仿真并回流" : turn.prompt_summary || "巡检正常",
        };
      }
    }
    const prev = get();
    const clarifyingNodes: AppState["clarifyingNodes"] = {};
    for (const turn of data.turns) {
      if (turn.generation !== data.run.generation || !["prepared", "running"].includes(turn.status) ||
          !turn.prompt_summary?.startsWith("[群聊澄清] ")) continue;
      const nodeId = turn.node_id;
      const active = prev.clarifyingNodes[nodeId];
      clarifyingNodes[nodeId] = active?.turnId === turn.id ? active : { turnId: turn.id, text: "", thinking: "" };
      if (!runtime[nodeId] || runtime[nodeId].status === "idle" || runtime[nodeId].status === "done") {
        runtime[nodeId] = { status: "aligning", shortSummary: "群聊回复中…" };
      }
    }
    const agentIds = graph.nodes.filter((node) => node.type.startsWith("agent.")).map((node) => node.id);
    const validSplitTargets = prev.entryNodeId ? ["room", ...agentIds] : agentIds;
    set({
      activeRunTitle: data.run.title, activeProjectName: data.project.name, branchName: data.run.branch_name,
      runStatus: data.run.status, hasFollowUp: data.hasFollowUp, generation: data.run.generation,
      iteration: data.run.current_iteration, maxIterations: data.run.max_iterations,
      permissionPolicy: data.run.permission_policy ?? data.project.permission_policy ?? null,
      entryNodeId: graph.entryNodeId,
      graphEditable: data.run.status === "aligning" && !data.executions.some(e => JSON.parse(e.input_json).metadata?.privateMessage !== true),
      paramsEditable: data.run.status === "aligning" || data.run.status === "paused",
      singleTarget: agentIds.includes(prev.singleTarget) ? prev.singleTarget : "room",
      selectedNodeId: graph.nodes.some((node) => node.id === prev.selectedNodeId) ? prev.selectedNodeId : graph.entryNodeId,
      selectedEdgeId: graph.edges.some((edge) => edge.id === prev.selectedEdgeId) ? prev.selectedEdgeId : "",
      splitTopTarget: validSplitTargets.includes(prev.splitTopTarget) ? prev.splitTopTarget : agentIds[0] ?? "room",
      splitBottomTarget: validSplitTargets.includes(prev.splitBottomTarget) ? prev.splitBottomTarget : agentIds[1] ?? "room",
      selectedCondaEnv: graph.nodes.find((node) => node.type === "sim.mujoco")?.config.condaEnv ?? data.project.conda_env ?? "",
      nodes: graph.nodes, edges: graph.edges, nodeRuntime: runtime, clarifyingNodes,
      roomMessages: data.roomMessages,
      privateStreams: privateHistory(data, prev.privateStreams),
      pendingDecisions: data.pendingDecisions, simHistory: data.simIterations, bestSimIterationId: data.bestSimIterationId ?? null,
      diffRevision: data.executions.filter(e => e.state === "done").length, lastEvent: data.lastEvent,
      retryableExecutions,
      lastEventSeq: Math.max(prev.lastEventSeq, data.lastEvent?.seq ?? 0),
      runs: prev.runs.map((run) => run.id === runId ? data.run : run),
    });
    drainBufferedEvents();
  };

  const scheduleRefresh = () => {
    refreshTimer ??= setTimeout(() => {
      refreshTimer = undefined;
      void refresh().catch(showError);
    }, 32);
  };

  const applyIncrementalRunEvent = (kind: string, seq: number, payload: Record<string, unknown>): boolean => {
    const state = get();
    set({ lastEventSeq: seq, lastEvent: { runId: state.activeRunId, seq, kind, payload } });
    if (kind === "clarification_node_started" && typeof payload.nodeId === "string") {
      const nodeId = payload.nodeId;
      const turnId = typeof payload.turnId === "string" ? payload.turnId : "";
      set((s) => ({
        clarifyingNodes: { ...s.clarifyingNodes, [nodeId]: { turnId, text: "", thinking: "" } },
        nodeRuntime: { ...s.nodeRuntime, [nodeId]: { status: "aligning", shortSummary: "群聊回复中…" } },
      }));
      return true;
    }
    if (kind === "clarification_node_finished" && typeof payload.nodeId === "string") {
      const nodeId = payload.nodeId;
      set((s) => {
        const active = s.clarifyingNodes[nodeId];
        if (!active || active.turnId !== payload.turnId) return {};
        const next = { ...s.clarifyingNodes };
        delete next[nodeId];
        return { clarifyingNodes: next };
      });
      return false;
    }
    if (kind === "room_message" && payload.message && typeof payload.message === "object") {
      const msg = payload.message as RoomMessage;
      set((s) => {
        if (s.roomMessages.some((m) => m.id === msg.id || m.seq === msg.seq)) return {};
        const ended = s.runStatus === "awaiting_merge" || s.runStatus === "completed" || s.runStatus === "exhausted";
        const isFollowUp = ended && msg.sender === "user" && msg.kind !== "advisor_question";
        return {
          roomMessages: [...s.roomMessages, msg],
          hasFollowUp: s.hasFollowUp || isFollowUp,
        };
      });
      return true;
    }
    if (kind === "node_execution_started" && typeof payload.nodeId === "string") {
      const nodeId = payload.nodeId;
      set((s) => ({
        nodeRuntime: { ...s.nodeRuntime, [nodeId]: { status: "thinking", shortSummary: "" } },
      }));
      return true;
    }
    if (kind === "workflow_paused") {
      set({ runStatus: "paused", paramsEditable: true });
      return true;
    }
    if (kind === "workflow_resumed") {
      set({ runStatus: "running", paramsEditable: false });
      return true;
    }
    return false;
  };

  function drainBufferedEvents(): void {
    for (const seq of bufferedEvents.keys()) if (seq <= get().lastEventSeq) bufferedEvents.delete(seq);
    let event = bufferedEvents.get(get().lastEventSeq + 1);
    let refreshNeeded = false;
    while (event) {
      bufferedEvents.delete(event.seq);
      if (!applyIncrementalRunEvent(event.kind, event.seq, event.payload)) refreshNeeded = true;
      event = bufferedEvents.get(get().lastEventSeq + 1);
    }
    if (refreshNeeded) scheduleRefresh();
  }

  async function replayEvents(): Promise<void> {
    const runId = get().activeRunId;
    if (!runId || replayPending) return;
    const version = ++replayVersion;
    replayPending = true;
    try {
      const missed = await getBridge().rpc("runs/replayEvents", { runId, afterSeq: get().lastEventSeq, limit: 201 });
      if (version !== replayVersion) return;
      if (missed.length > 200) {
        await refresh(runId);
      } else {
        for (const event of missed) bufferedEvents.set(event.seq, event);
        drainBufferedEvents();
        if (bufferedEvents.size) await refresh(runId);
      }
    } catch {
      if (version === replayVersion) await refresh(runId).catch(showError);
    } finally {
      if (version === replayVersion) replayPending = false;
    }
  }

  return {
    refresh, scheduleRefresh, replayEvents,
    receive(event: RunEventEnvelope) {
      if (event.seq <= get().lastEventSeq) return;
      bufferedEvents.set(event.seq, event);
      drainBufferedEvents();
      if (bufferedEvents.size) void replayEvents();
    },
    reset() {
      bufferedEvents.clear();
      replayVersion++;
      requestVersion++;
      replayPending = false;
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    },
  };
}
