import { readyPendingJoins } from "./pending-joins.js";
import type {
  EarlyStopAckRecord,
  EarlyStopPauseRecord,
  NodeExecutionRow,
  SimFlowStore,
  WorkflowRunRow,
} from "@simflow/db";
import {
  MAX_WORKFLOW_ITERATIONS,
  type HandoffEnvelope,
  type WorkflowEdgeSpec,
  type WorkflowGraphSpec,
  type WorkflowNodeSpec,
} from "@simflow/protocol";
import { checkPatienceEarlyStop, type MetricSample } from "./circuit-breakers.js";
import { isEligibleSimReport, matchesEdge, mergeJoinedEnvelopes, parseJsonRecord } from "./join-merger.js";
import { evaluateSafeCondition } from "./safe-eval.js";
import { listEligibleSimCandidates, resolveGraphPrimaryMetric, resolveRunBestSimCandidate, selectBestSimCandidate } from "./sim-metrics.js";

export class EdgeRouter {
  constructor(
    private readonly store: SimFlowStore,
    private readonly emit: (runId: string, kind: string, payload: Record<string, unknown>) => void,
    private readonly deliver: (runId: string, summary: string, artifacts: string[]) => void,
  ) {}

  iterationLimit(run: WorkflowRunRow, node?: WorkflowNodeSpec): number {
    return Math.min(run.max_iterations, node?.config.maxIterations ?? MAX_WORKFLOW_ITERATIONS, MAX_WORKFLOW_ITERATIONS);
  }

  exhaustRun(run: WorkflowRunRow, iteration: number, maxIterations: number, reason: string, envelope?: HandoffEnvelope): void {
    const current = this.store.getRun(run.id);
    if (!current || current.generation !== run.generation || current.status === "exhausted") return;
    const rows = this.store.listSimIterations(run.id).filter((row) => row.generation === run.generation);
    const best = resolveRunBestSimCandidate(current, rows);
    const sim = best ? rows.find((row) => row.id === best.simIterationId)
      : rows.filter((row) => row.report_status === "valid").at(-1) ?? rows.at(-1);
    const execution = sim?.execution_id ? this.store.getExecution(sim.execution_id) : undefined;
    const simEnvelope = parseJsonRecord<HandoffEnvelope>(execution?.result_json);
    const commitSha = sim?.commit_sha ?? envelope?.commitSha ?? null;
    const artifacts = simEnvelope?.artifacts ?? envelope?.artifacts ?? [];
    const simStatus = sim?.runner_status === "completed" ? simEnvelope?.report?.status ?? "completed" : sim?.runner_status;
    const result = best
      ? `已交付第 ${best.iteration} 轮有效结果，${best.primaryMetricName}=${best.value}。`
      : sim
        ? `已交付第 ${sim.iteration} 轮已有结果，仿真状态=${simStatus}，报告=${sim.report_status}。`
        : "已交付当前执行记录与诊断。";
    this.store.db.transaction(() => {
      this.store.db.prepare(`
        UPDATE node_executions SET state = 'cancelled'
        WHERE run_id = ? AND generation = ? AND state IN ('ready', 'waiting')
      `).run(run.id, run.generation);
      this.store.db.prepare(`
        UPDATE pending_decisions SET state = 'expired'
        WHERE kind IN ('breakpoint', 'human_gate') AND state IN ('pending', 'decided')
          AND execution_id IN (SELECT id FROM node_executions WHERE run_id = ? AND generation = ?)
      `).run(run.id, run.generation);
      if (current.early_stop_pause_json) this.store.setEarlyStopPause(run.id, null);
      this.deliver(run.id, `${reason} ${result}${commitSha ? ` 提交 ${commitSha}。` : ""}`, artifacts);
      this.store.updateRunStatus(run.id, "exhausted");
    })();
    this.emit(run.id, "run_exhausted", {
      iteration,
      maxIterations,
      reason,
      bestIteration: best?.iteration ?? null,
      bestSimIterationId: best?.simIterationId ?? null,
      deliveredSimIterationId: sim?.id ?? null,
      commitSha,
      artifacts,
    });
  }

  inferPrimaryOutputPort(node: WorkflowNodeSpec): HandoffEnvelope["portType"] {
    if (node.role === "architect") return "spec";
    if (node.role === "lead_dev") return "worktree";
    if (node.role === "reviewer") return "review";
    if (node.type === "check.shell") return "check_report";
    if (node.type === "sim.mujoco") return "sim_report";
    return "control";
  }

  dispatchRoutedEdge(
    run: WorkflowRunRow,
    node: WorkflowNodeSpec,
    edge: WorkflowEdgeSpec,
    exec: NodeExecutionRow,
    envelope: HandoffEnvelope,
  ): boolean {
    const maxIterations = this.iterationLimit(run, node);
    if (edge.kind === "review_retry") {
      const maxRetries = node.config.maxReviewRetries ?? 2;
      const nextReviewAttempt = exec.review_attempt + 1;
      if (nextReviewAttempt > maxRetries) {
        this.emit(run.id, "review_retry_exhausted", {
          nodeId: node.id, iteration: exec.iteration, reviewAttempt: nextReviewAttempt, maxRetries,
        });
        this.exhaustRun(run, exec.iteration, maxIterations, `第 ${exec.iteration} 轮审查返工已达上限。 ${envelope.summary}`, envelope);
        return false;
      }
      if (exec.iteration >= maxIterations) {
        this.exhaustRun(run, exec.iteration, maxIterations, `最后一轮未通过审查。 ${envelope.summary}`, envelope);
        return false;
      }
      this.dispatchEdge(run, edge, exec, envelope, exec.iteration, nextReviewAttempt);
      return true;
    }

    if (edge.kind === "iteration_feedback") {
      if (exec.iteration >= maxIterations) {
        this.exhaustRun(run, exec.iteration, maxIterations, `已达 ${maxIterations} 轮上限。 ${envelope.summary}`, envelope);
        return false;
      }
      const nextIter = exec.iteration + 1;
      this.store.advanceRunIteration(run.id, exec.generation, nextIter);
      this.dispatchEdge(run, edge, exec, envelope, nextIter, 0);
      return true;
    }

    const nextReviewAttempt =
      node.role === "reviewer" || node.type === "check.shell" || node.type === "control.human_gate"
        ? 0
        : exec.review_attempt;
    this.dispatchEdge(run, edge, exec, envelope, exec.iteration, nextReviewAttempt);
    return true;
  }

  routeOutgoingEdges(
    run: WorkflowRunRow,
    graph: WorkflowGraphSpec,
    node: WorkflowNodeSpec,
    exec: NodeExecutionRow,
    envelope: HandoffEnvelope,
    simPassed: boolean | null,
  ): void {
    if (this.store.getRun(run.id)?.status === "exhausted") return;
    if (node.type === "control.loop_gate") {
      this.routeLoopGate(run, graph, node, exec, envelope);
      return;
    }

    const outEdges = graph.edges.filter((e) => e.source === node.id);
    const scope: Record<string, unknown> = {
      review: envelope.review,
      report: envelope.report,
      check: envelope.check,
      human: envelope.human,
      iteration: exec.iteration,
      gate: {
        passed:
          node.type === "check.shell"
            ? envelope.check?.passed === true
            : node.type === "control.human_gate"
              ? envelope.human?.approved === true
              : simPassed === true,
      },
    };

    if (node.type === "check.shell") {
      const checkPassed = envelope.check?.passed === true;
      let dispatched = 0;
      for (const edge of outEdges) {
        const matched = edge.condition
          ? matchesEdge(edge, scope)
          : checkPassed
            ? edge.kind === "forward"
            : edge.kind === "review_retry" || edge.kind === "iteration_feedback";
        if (!matched) continue;
        if (!this.dispatchRoutedEdge(run, node, edge, exec, envelope)) return;
        dispatched += 1;
      }
      const reason =
        !checkPassed && dispatched === 0
          ? `命令门禁未通过：${envelope.summary}`
          : outEdges.length > 0 && dispatched === 0
            ? `节点 ${node.label} 的输出没有匹配的下游边`
            : undefined;
      this.finishIfIdle(run.id, reason);
      return;
    }

    if (node.type === "control.human_gate") {
      const approved = envelope.human?.approved === true;
      if (approved && outEdges.length === 0) {
        this.store.updateExecutionState(exec.id, exec.generation, "done", {
          ...envelope,
          metadata: { ...envelope.metadata, terminalGatePassed: true },
        });
        this.finishIfIdle(run.id);
        return;
      }
      let dispatched = 0;
      for (const edge of outEdges) {
        const matched = edge.condition
          ? matchesEdge(edge, scope)
          : approved
            ? edge.kind === "forward"
            : edge.kind === "review_retry" || edge.kind === "iteration_feedback";
        if (!matched) continue;
        if (!this.dispatchRoutedEdge(run, node, edge, exec, envelope)) return;
        dispatched += 1;
      }
      const reason =
        dispatched === 0
          ? approved
            ? `人工审批节点 ${node.label} 通过后没有匹配的下游连线`
            : `人工审批已打回，节点 ${node.label} 没有配置打回或反馈连线`
          : undefined;
      this.finishIfIdle(run.id, reason);
      return;
    }

    if (node.type === "control.router") {
      const mode = node.config.routingMode ?? "first_match";
      const conditioned = outEdges.filter((e) => Boolean(e.condition?.trim()));
      const fallbacks = outEdges.filter((e) => !e.condition?.trim());
      let matched: WorkflowEdgeSpec[] = [];
      for (const edge of conditioned) {
        if (!matchesEdge(edge, scope)) continue;
        matched.push(edge);
        if (mode === "first_match") break;
      }
      if (matched.length === 0 && fallbacks.length > 0) {
        matched = mode === "first_match" ? [fallbacks[0]!] : fallbacks;
      }
      for (const edge of matched) {
        if (!this.dispatchRoutedEdge(run, node, edge, exec, envelope)) return;
      }
      const unmatchedBehavior = node.config.unmatchedBehavior ?? "block";
      const reason =
        matched.length === 0 && unmatchedBehavior !== "complete"
          ? `条件路由节点 ${node.label} 没有匹配的分支连线`
          : undefined;
      this.finishIfIdle(run.id, reason);
      return;
    }

    const matched = outEdges.filter(edge => matchesEdge(edge, scope));
    for (const edge of matched) {
      if (!this.dispatchRoutedEdge(run, node, edge, exec, envelope)) return;
    }
    const noRoute = !matched.length && outEdges.length ? `节点 ${node.label} 的输出没有匹配的下游边` : undefined;
    const failedSim = !matched.length && node.type === "sim.mujoco" && simPassed === false ? "仿真未通过验收" : undefined;
    this.finishIfIdle(run.id, noRoute ?? failedSim);
  }

  private routeLoopGate(
    run: WorkflowRunRow,
    graph: WorkflowGraphSpec,
    node: WorkflowNodeSpec,
    exec: NodeExecutionRow,
    envelope: HandoffEnvelope,
  ): void {
    const incoming = JSON.parse(exec.input_json) as HandoffEnvelope;
    const incomingReport = envelope.report ?? incoming.report;
    const reportStatus = envelope.reportStatus ?? incoming.reportStatus;
    const runnerStatus = envelope.runnerStatus ?? incoming.runnerStatus;
    const metricSpec = resolveGraphPrimaryMetric(graph, { simNodeId: incoming.fromNodeId, gateNodeId: node.id });
    const passExpr = metricSpec.passExpression;
    const primaryMetric = metricSpec.primaryMetric;
    const direction = metricSpec.direction;

    let passed = false;
    if (isEligibleSimReport(incomingReport, reportStatus, runnerStatus, primaryMetric, passExpr)) {
      if (passExpr) {
        const ev = evaluateSafeCondition(passExpr, { report: incomingReport });
        passed = ev.ok && ev.value;
      } else {
        passed = true;
      }
    }

    const gateScope = {
      report: incomingReport,
      review: envelope.review,
      check: envelope.check,
      human: envelope.human,
      iteration: exec.iteration,
      gate: { passed },
    };

    if (passed) {
      const downstream = graph.edges.filter((edge) => edge.source === node.id && edge.kind === "forward" && matchesEdge(edge, gateScope));
      if (downstream.length) {
        for (const edge of downstream) this.dispatchEdge(run, edge, exec, envelope, exec.iteration, 0);
        return;
      }
      this.store.updateExecutionState(exec.id, exec.generation, "done", {
        ...envelope,
        metadata: { ...envelope.metadata, terminalGatePassed: true },
      });
      this.finishIfIdle(run.id);
      return;
    }

    const failurePath = graph.edges.filter(
      (edge) => edge.source === node.id && edge.kind === "forward" && edge.condition && matchesEdge(edge, { ...gateScope, gate: { passed: false } }),
    );
    if (failurePath.length) {
      for (const edge of failurePath) this.dispatchEdge(run, edge, exec, envelope, exec.iteration, 0);
      return;
    }

    const maxIter = this.iterationLimit(run, node);
    if (exec.iteration >= maxIter) {
      this.exhaustRun(run, exec.iteration, maxIter, `已达 ${maxIter} 轮上限，验收未通过。`, envelope);
      return;
    }

    const allSims = this.store.listSimIterations(run.id);
    const candidates = listEligibleSimCandidates(allSims, exec.generation, primaryMetric);
    const samples: MetricSample[] = candidates.map((c) => ({
      iteration: c.iteration,
      attempt: c.attempt,
      simIterationId: c.simIterationId,
      commitSha: c.commitSha,
      value: c.value,
    }));
    const currentRun = this.store.getRun(run.id);
    const ack = parseJsonRecord<EarlyStopAckRecord>(currentRun?.early_stop_ack_json);
    const validAck = ack && ack.generation === exec.generation ? ack : undefined;
    const early = checkPatienceEarlyStop(samples, {
      direction,
      patience: node.config.patience ?? 2,
      minImprovementRatio: node.config.minImprovementRatio ?? 0.02,
      acknowledgedCount: validAck?.acknowledgedSampleCount,
      acknowledgedSimIterationId: validAck?.acknowledgedSimIterationId,
    });
    if (early.shouldStop) {
      const bestCandidate = selectBestSimCandidate(allSims, exec.generation, primaryMetric, direction);
      const pauseRecord: EarlyStopPauseRecord = {
        generation: exec.generation,
        gateExecutionId: exec.id,
        gateNodeId: node.id,
        iteration: exec.iteration,
        primaryMetric,
        direction,
        lastSimIterationId: candidates.at(-1)?.simIterationId ?? incoming.simIterationId ?? null,
        sampleCountAtPause: candidates.length,
        reason: early.reason ?? "核心指标触发早停，已暂停等待确认。",
      };
      this.store.db.transaction(() => {
        this.store.updateRunStatus(run.id, "paused");
        this.store.setEarlyStopPause(run.id, pauseRecord);
      })();
      this.emit(run.id, "circuit_breaker_tripped", {
        reason: early.reason,
        bestIteration: bestCandidate?.iteration ?? early.bestIteration,
        bestSimIterationId: bestCandidate?.simIterationId ?? early.bestSimIterationId ?? null,
        gateExecutionId: exec.id,
        iteration: exec.iteration,
      });
      return;
    }

    const fbEdges = graph.edges.filter((e) => e.source === node.id && e.kind === "iteration_feedback");
    const matchedFeedback = fbEdges.filter(edge => matchesEdge(edge, gateScope));
    for (const edge of matchedFeedback) {
      this.dispatchRoutedEdge(run, node, edge, exec, envelope);
    }
    this.finishIfIdle(run.id, matchedFeedback.length ? undefined : "门控未通过，图中没有匹配的反馈边");
  }

  finishIfIdle(runId: string, blockedReason?: string): void {
    const run = this.store.getRun(runId);
    if (run?.status !== "running") return;
    if (blockedReason) {
      const maxIterations = this.iterationLimit(run);
      if (run.current_iteration >= maxIterations) {
        this.exhaustRun(run, run.current_iteration, maxIterations, blockedReason);
        return;
      }
      this.store.updateRunStatus(runId, "failed");
      this.emit(runId, "workflow_blocked", { reason: blockedReason });
      return;
    }
    const executions = this.store.listExecutions(runId).filter((execution) => execution.generation === run.generation);
    const active = executions.filter(e => ["ready", "running", "waiting"].includes(e.state));
    const readyJoins = readyPendingJoins(this.store, run, active);
    for (const batch of readyJoins) {
      this.enqueueJoin(run, batch.node, batch.key, batch.edgeId, batch.iteration, batch.review, batch.envelopes);
    }
    if (readyJoins.length) return;
    if (active.length) return;
    if (this.store.listPendingDecisions(runId).some((decision) => decision.kind === "breakpoint" || decision.kind === "human_gate")) {
      this.store.updateRunStatus(runId, "paused");
      return;
    }

    const accepted =
      executions.find(
        (execution) =>
          execution.state === "done" && execution.result_json && JSON.parse(execution.result_json).metadata?.terminalGatePassed,
      );
    if (accepted && accepted.result_json) {
      this.store.updateRunStatus(runId, "awaiting_merge");
      this.emit(runId, "run_awaiting_merge", {
        iteration: accepted.iteration,
        commitSha: JSON.parse(accepted.result_json).commitSha,
      });
      return;
    }
    this.store.updateRunStatus(runId, "completed");
    this.emit(runId, "workflow_completed", {});
  }

  private enqueueJoin(run: WorkflowRunRow, node: WorkflowNodeSpec, joinKey: string, edgeId: string,
    iteration: number, reviewAttempt: number, envelopes: HandoffEnvelope[]): string {
    const strategy = node.config.joinStrategy ?? "all";
    const mergedEnvelope = mergeJoinedEnvelopes(node, envelopes, {
      iteration,
      generation: run.generation,
      consensusVersion: run.consensus_version,
      strategy,
    });
    const { created, execution } = this.store.enqueueNodeExecution({
      runId: run.id,
      activationKey: joinKey,
      nodeId: node.id,
      iteration,
      reviewAttempt,
      generation: run.generation,
      inputPayload: mergedEnvelope,
    });
    if (created) {
      this.emit(run.id, "edge_dispatched", {
        edgeId,
        executionId: execution.id,
        targetNodeId: node.id,
        iteration,
        reviewAttempt,
        joinedCount: envelopes.length,
      });
    }
    return execution.id;
  }

  dispatchEdge(
    run: WorkflowRunRow,
    edge: WorkflowEdgeSpec,
    sourceExec: NodeExecutionRow,
    envelope: HandoffEnvelope,
    targetIteration: number,
    targetReviewAttempt: number,
  ): string | undefined {
    if (targetIteration > this.iterationLimit(run)) return;
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const targetNode = graph.nodes.find((n) => n.id === edge.target);

    if (targetNode?.type === "control.join" && !edge.breakpoint) {
      const joinKey = `gen:${sourceExec.generation}:iter:${targetIteration}:rev:${targetReviewAttempt}:join:${targetNode.id}`;
      const { arrivedCount, slots } = this.store.recordJoinArrival({
        runId: run.id,
        joinKey,
        sourceEdgeId: edge.id,
        sourceExecutionId: sourceExec.id,
        envelope: { ...envelope, portType: edge.targetPort },
      });
      const incomingForwardEdges = graph.edges.filter((e) => e.target === targetNode.id && e.kind === "forward");
      const strategy = targetNode.config.joinStrategy ?? "all";
      const expected = strategy === "any" ? 1 : Math.max(1, incomingForwardEdges.length);

      this.emit(run.id, "join_branch_arrived", {
        joinNodeId: targetNode.id,
        joinKey,
        sourceNodeId: sourceExec.node_id,
        sourceEdgeId: edge.id,
        arrivedCount,
        expectedCount: expected,
      });
      if (arrivedCount < expected) return;

      return this.enqueueJoin(run, targetNode, joinKey, edge.id, targetIteration, targetReviewAttempt, slots.map(s => s.envelope));
    }

    const activationKey = `gen:${sourceExec.generation}:iter:${targetIteration}:rev:${targetReviewAttempt}:edge:${edge.id}:from:${sourceExec.id}`;
    envelope = { ...envelope, portType: edge.targetPort };
    if (edge.breakpoint) {
      const requestKey = `bp:${activationKey}`;
      const { created, decision } = this.store.createPendingDecision({
        executionId: sourceExec.id,
        kind: "breakpoint",
        requestKey,
        payload: {
          edgeId: edge.id,
          targetNodeId: edge.target,
          targetIteration,
          targetReviewAttempt,
          generation: sourceExec.generation,
          activationKey,
          envelope,
        },
      });
      if (created) {
        this.store.updateRunStatus(run.id, "paused");
        this.emit(run.id, "breakpoint_waiting", {
          decisionId: decision.id,
          edgeId: edge.id,
          targetNodeId: edge.target,
          envelope,
        });
      }
      return;
    }

    const { created, execution } = this.store.enqueueNodeExecution({
      runId: run.id,
      activationKey,
      nodeId: edge.target,
      iteration: targetIteration,
      reviewAttempt: targetReviewAttempt,
      generation: sourceExec.generation,
      inputPayload: envelope,
    });
    if (created) {
      this.emit(run.id, "edge_dispatched", {
        edgeId: edge.id,
        executionId: execution.id,
        targetNodeId: edge.target,
        iteration: targetIteration,
        reviewAttempt: targetReviewAttempt,
      });
    }
    return execution.id;
  }
}
