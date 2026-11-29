import type { NodeExecutionRow, SimFlowStore, WorkflowRunRow } from "@simflow/db";
import type { HandoffEnvelope, HumanDecision, RoomMessage, RoomSender, RoomTarget, WorkflowGraphSpec, WorkflowNodeSpec } from "@simflow/protocol";
import type { EdgeRouter } from "./edge-router.js";

export class DecisionCoordinator {
  constructor(
    private readonly store: SimFlowStore,
    private readonly router: EdgeRouter,
    private readonly emit: (runId: string, kind: string, payload: Record<string, unknown>) => void,
    private readonly postGroupMessage: (input: {
      runId: string;
      sender: RoomSender;
      target: RoomTarget;
      content: string;
      kind?: RoomMessage["kind"];
      attachments?: string[];
    }) => RoomMessage,
  ) {}

  suspendForHumanGate(
    run: WorkflowRunRow,
    node: WorkflowNodeSpec,
    exec: NodeExecutionRow,
    incomingEnvelope: HandoffEnvelope,
  ): void {
    const waitingCommitted = this.store.updateExecutionState(exec.id, exec.generation, "waiting");
    if (!waitingCommitted) return;
    const approvalPrompt = node.config.approvalPrompt?.trim() || "请核对上游产出与改动，决定是否放行到下一环节。";
    const checklist = node.config.checklist ?? [];
    const allowReject = node.config.allowReject !== false;
    const { created, decision } = this.store.createPendingDecision({
      executionId: exec.id,
      kind: "human_gate",
      requestKey: `hg:${exec.activation_key}`,
      payload: {
        nodeId: node.id,
        nodeLabel: node.label,
        approvalPrompt,
        checklist,
        allowReject,
        iteration: exec.iteration,
        reviewAttempt: exec.review_attempt,
        generation: exec.generation,
        incomingSummary: incomingEnvelope.summary,
        artifacts: incomingEnvelope.artifacts,
        incomingEnvelope,
      },
    });
    if (created) {
      this.store.updateRunStatus(run.id, "paused");
      this.emit(run.id, "human_gate_waiting", {
        decisionId: decision.id,
        executionId: exec.id,
        nodeId: node.id,
        nodeLabel: node.label,
        approvalPrompt,
        checklist,
        allowReject,
        incomingSummary: incomingEnvelope.summary,
      });
    }
  }

  releaseBreakpoint(decisionId: string, editedEnvelope?: HandoffEnvelope): { released: boolean; executionId?: string } {
    const decision = this.store.getDecision(decisionId);
    if (decision?.kind !== "breakpoint" || decision.state !== "pending") return { released: false };
    return this.store.db.transaction(() => {
      const resolved = this.store.resolvePendingDecision(decisionId, {
        action: "release",
        edited: Boolean(editedEnvelope),
      });
      if (!resolved.won || !resolved.decision) return { released: false };
  
      const payload = JSON.parse(resolved.decision.payload_json) as {
        edgeId: string;
        targetNodeId: string;
        targetIteration: number;
        targetReviewAttempt: number;
        generation: number;
        activationKey: string;
        envelope: HandoffEnvelope;
      };
  
      const sourceExec = this.store.getExecution(resolved.decision.execution_id);
      if (!sourceExec) return { released: false };
      const run = this.store.getRun(sourceExec.run_id);
      if (!run || run.generation !== payload.generation) return { released: false };
  
      this.store.updateRunStatus(run.id, "running");
      const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
      const edge = graph.edges.find(e => e.id === payload.edgeId);
      if (!edge) throw new Error("断点关联的边已移除");
      const executionId = this.router.dispatchEdge(run, { ...edge, breakpoint: false }, sourceExec,
        editedEnvelope ?? payload.envelope, payload.targetIteration, payload.targetReviewAttempt);
  
      this.store.markDecisionDelivered(decisionId);
      this.emit(run.id, "breakpoint_released", {
        decisionId,
        edgeId: payload.edgeId,
        executionId,
      });
      this.router.finishIfIdle(run.id);
      return { released: true, executionId };
    })();
  }

  resolveHumanGate(
    decisionId: string,
    input: { action: "approve" | "reject" | "abort"; comment?: string },
  ): { resolved: boolean; action?: "approve" | "reject" | "abort" } {
    const decision = this.store.getDecision(decisionId);
    if (decision?.kind !== "human_gate" || decision.state !== "pending") return { resolved: false };

    const payload = JSON.parse(decision.payload_json) as {
      nodeId: string;
      nodeLabel: string;
      allowReject?: boolean;
      iteration: number;
      reviewAttempt: number;
      generation: number;
      incomingEnvelope: HandoffEnvelope;
    };

    if (input.action === "reject" && payload.allowReject === false) {
      throw new Error("该人工审批节点未启用打回选项");
    }

    const comment = (input.comment ?? "").trim();
    const resolved = this.store.resolvePendingDecision(decisionId, { action: input.action, comment });
    if (!resolved.won || !resolved.decision) return { resolved: false };

    const exec = this.store.getExecution(resolved.decision.execution_id);
    if (!exec) return { resolved: false };
    const run = this.store.getRun(exec.run_id);
    if (!run || run.generation !== payload.generation) {
      this.store.markDecisionDelivered(decisionId);
      return { resolved: false };
    }

    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const node = graph.nodes.find((n) => n.id === payload.nodeId);
    if (!node) {
      this.store.markDecisionDelivered(decisionId);
      return { resolved: false };
    }

    if (input.action === "abort") {
      this.store.updateExecutionState(exec.id, exec.generation, "cancelled", {
        summary: comment ? `[人工审批中止] ${comment}` : `${node.label}：人工审批中止`,
      });
      this.store.markDecisionDelivered(decisionId);
      this.store.updateRunStatus(run.id, "cancelled");
      this.emit(run.id, "human_gate_resolved", { decisionId, nodeId: node.id, action: "abort", comment });
      this.postGroupMessage({
        runId: run.id,
        sender: "system",
        target: "all",
        kind: "milestone",
        content: `[Iter #${exec.iteration}] ${node.label}：人工审批中止${comment ? ` — ${comment}` : ""}`,
      });
      return { resolved: true, action: "abort" };
    }

    const humanDecision: HumanDecision = {
      approved: input.action === "approve",
      action: input.action,
      comment,
      decidedAt: Date.now(),
    };
    const summary =
      input.action === "approve"
        ? comment
          ? `[人工审批通过] ${comment}`
          : `${node.label}：人工审批通过`
        : comment
          ? `[人工审批打回] ${comment}`
          : `${node.label}：人工审批打回修改`;

    const incoming = payload.incomingEnvelope;
    const outgoingEnvelope: HandoffEnvelope = {
      fromNodeId: node.id,
      portType: "control",
      iteration: exec.iteration,
      generation: exec.generation,
      consensusVersion: run.consensus_version,
      commitSha: incoming.commitSha,
      specPath: incoming.specPath,
      summary,
      review: incoming.review,
      check: incoming.check,
      human: humanDecision,
      report: incoming.report,
      simIterationId: incoming.simIterationId,
      reportStatus: incoming.reportStatus,
      runnerStatus: incoming.runnerStatus,
      watchdog: incoming.watchdog,
      artifacts: incoming.artifacts ?? [],
    };

    const committed = this.store.updateExecutionState(exec.id, exec.generation, "done", outgoingEnvelope);
    this.store.markDecisionDelivered(decisionId);
    if (!committed) return { resolved: false };

    this.store.updateRunStatus(run.id, "running");
    this.emit(run.id, "human_gate_resolved", { decisionId, nodeId: node.id, action: input.action, comment });
    this.emit(run.id, "node_execution_completed", {
      executionId: exec.id,
      nodeId: node.id,
      iteration: exec.iteration,
      summary,
      humanApproved: humanDecision.approved,
    });
    this.postGroupMessage({
      runId: run.id,
      sender: "system",
      target: "all",
      kind: "milestone",
      content: `[Iter #${exec.iteration}] ${summary}`,
      attachments: outgoingEnvelope.artifacts,
    });

    this.router.routeOutgoingEdges(run, graph, node, exec, outgoingEnvelope, null);
    return { resolved: true, action: input.action };
  }
}
