import type { SimFlowStore, WorkflowRunRow } from "@simflow/db";
import { isCompanionRole, type WorkflowGraphSpec } from "@simflow/protocol";
import type { AgentExecutor } from "./agent-executor.js";
import { buildAdvisorContext } from "./run-state-builder.js";

export interface PrivateChatDeps {
  store: SimFlowStore;
  agents: AgentExecutor;
  signal: AbortSignal;
  artifactsRoot: (run: WorkflowRunRow) => string;
  broadcast: (payload: Record<string, unknown>) => void;
  publish: (runId: string, kind: string, payload: Record<string, unknown>) => void;
  scheduleAdvisor: (runId: string, nodeId: string, work: () => Promise<unknown>) => void;
}

export function enqueueDecoupledPrivateChat(
  deps: PrivateChatDeps,
  run: WorkflowRunRow,
  nodeId: string,
  content: string,
): { ok: true; turnId: string } {
  const { store, agents, signal, artifactsRoot, broadcast, publish, scheduleAdvisor } = deps;
  const runId = run.id;
  const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
  const node = graph.nodes.find((item) => item.id === nodeId);
  if (!node || !node.type.startsWith("agent.")) throw new Error("找不到该 Agent 节点");
  const companion = isCompanionRole(node.role);
  if (!companion && !["aligning", "running", "paused", "awaiting_merge", "completed", "exhausted"].includes(run.status)) {
    throw new Error("当前运行无法接收私聊");
  }
  const privateRef =
    node.role === "watchdog" ? "watchdog/private" : node.role === "advisor" ? "advisor/private" : "agent/private";
  const turn = store.prepareAgentTurnWithRoomDelta({
    runId,
    nodeId,
    iteration: run.current_iteration,
    promptRef: privateRef,
    promptSummary: content,
    ignoreDeferredCeiling: true,
  });
  publish(runId, "advisor_private_queued", { nodeId, turnId: turn.turnId });
  scheduleAdvisor(runId, nodeId, async () => {
    try {
      const current = store.getRun(runId);
      if (!current) return;
      const turns = store.listAgentTurns(runId, nodeId);
      const earlier = turns
        .slice(0, turns.findIndex((item) => item.id === turn.turnId))
        .filter((item) => (item.prompt_ref === privateRef || item.prompt_ref === "watchdog/inspect") && item.status === "done")
        .slice(-10)
        .map((item) => [item.prompt_summary, item.response_text]);
      const answer = await agents.discussion.clarify({
        run: current,
        node,
        privateQuestion: content,
        turnId: turn.turnId,
        roomDelta: store.listRoomMessages(runId, 0, turn.toSeq),
        signal,
        context:
          (companion
            ? buildAdvisorContext(store, current, artifactsRoot)
            : `当前运行状态：${current.status}，第 ${current.generation} 代第 ${current.current_iteration} 轮。`) +
          "\n此前私聊与巡检记录：" +
          JSON.stringify(earlier),
        onClarifyEvent: (targetNode, _activeTurnId, event) => {
          broadcast({
            type: "agent_event",
            runId,
            generation: current.generation,
            nodeId: targetNode.id,
            executionId: turn.turnId,
            event,
          });
        },
      });
      store.confirmAgentTurnDelivered({
        turnId: turn.turnId,
        status: "done",
        responseText: answer.text,
        externalTurnId: answer.externalTurnId,
        reasoningSummary: answer.reasoningSummary,
      });
    } catch (error) {
      store.confirmAgentTurnDelivered({
        turnId: turn.turnId,
        status: signal.aborted ? "interrupted" : "failed",
        responseText: error instanceof Error ? error.message : String(error),
      });
    } finally {
      publish(runId, "advisor_private_finished", { nodeId, turnId: turn.turnId });
    }
  });
  return { ok: true, turnId: turn.turnId };
}
