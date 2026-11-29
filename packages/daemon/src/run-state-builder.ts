import type { SimFlowStore, WorkflowRunRow } from "@simflow/db";
import { resolveRunBestSimCandidate } from "@simflow/engine";
import type { WorkflowGraphSpec } from "@simflow/protocol";
import type { DaemonRunState } from "./types.js";

export function buildAdvisorContext(
  store: SimFlowStore,
  run: WorkflowRunRow,
  artifactsRoot: (run: WorkflowRunRow) => string,
): string {
  const executions = store
    .listExecutions(run.id)
    .filter((item) => item.generation === run.generation && JSON.parse(item.input_json).metadata?.privateMessage !== true);
  const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
  return JSON.stringify({
    title: run.title,
    status: run.status,
    generation: run.generation,
    iteration: run.current_iteration,
    project: store.getProject(run.project_id)?.repo_path,
    artifacts: artifactsRoot(run),
    consensus: run.consensus_md_path,
    nodes: graph.nodes.map(({ id, label, role, type, config }) => ({
      id,
      label,
      role,
      type,
      model: config.model,
      effort: config.reasoningEffort,
      instructions: config.instructions,
      simCommand: config.simCommand,
      seedMode: config.seedMode,
      seedCount: config.seedCount,
      seedList: config.seedList,
      seedWorkers: config.seedWorkers,
      watchdogEnabled: config.watchdogEnabled,
      watchdogInitialDelaySeconds: config.watchdogInitialDelaySeconds,
      watchdogIntervalSeconds: config.watchdogIntervalSeconds,
      watchdogOnStall: config.watchdogOnStall,
      checkCommand: config.checkCommand,
      failMode: config.failMode,
      approvalPrompt: config.approvalPrompt,
      routingMode: config.routingMode,
      passExpression: config.passExpression,
      primaryMetric: config.primaryMetric,
    })),
    edges: graph.edges,
    executions: executions.slice(-12).map(({ node_id, state, result_json }) => ({
      node: node_id,
      state,
      result: result_json ? JSON.parse(result_json).summary ?? JSON.parse(result_json).error : undefined,
    })),
    decisions: store.listPendingDecisions(run.id).map((item) => ({ kind: item.kind, state: item.state })),
    simulations: store.listSimIterations(run.id).filter((item) => item.generation === run.generation).slice(-3),
    watchdogInspections: store
      .listAgentTurns(run.id)
      .filter((item) => item.prompt_ref === "watchdog/inspect")
      .slice(-5)
      .map((item) => ({
        node: item.node_id,
        iteration: item.iteration,
        status: item.status,
        summary: item.prompt_summary,
        report: item.response_text,
      })),
  });
}

export function buildRunState(
  store: SimFlowStore,
  run: WorkflowRunRow,
): DaemonRunState {
  const runId = run.id;
  const executions = store.listExecutions(runId);
  const simIterations = store.listSimIterations(runId);
  const bestCandidate = resolveRunBestSimCandidate(run, simIterations);
  return {
    run,
    project: store.getProject(run.project_id)!,
    executions,
    hasFollowUp: ["awaiting_merge", "completed", "exhausted"].includes(run.status) && store.firstFollowUpRoomSeq(runId) !== null,
    pendingDecisions: store.listPendingDecisions(runId),
    roomMessages: store.listRoomMessages(runId),
    turns: store.listAgentTurns(runId),
    simIterations,
    bestSimIterationId: bestCandidate?.simIterationId ?? null,
    lastEvent: store.getLastRunEvent(runId),
  };
}
