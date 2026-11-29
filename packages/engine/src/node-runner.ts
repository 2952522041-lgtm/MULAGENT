import { join } from "node:path";
import {
  type NodeExecutionRow,
  type SimFlowStore,
  type WorkflowRunRow
} from "@simflow/db";
import type {
  HandoffEnvelope, RoomMessage, WorkflowGraphSpec,
  WorkflowNodeSpec
} from "@simflow/protocol";
import { computeErrorSignature, detectStagnantError } from "./circuit-breakers.js";
import { atomicWriteFile, ClarificationCoordinator } from "./clarification-runner.js";
import { DecisionCoordinator } from "./decision-coordinator.js";
import { EdgeRouter } from "./edge-router.js";
import { isEligibleSimReport } from "./join-merger.js";
import { evaluateSafeCondition } from "./safe-eval.js";
import { buildSimConvergenceSummary, resolveGraphPrimaryMetric } from "./sim-metrics.js";
import type { NodeExecutionOutcome, NodeExecutorFn } from "./workflow-engine.js";

export class NodeRunner {
  constructor(
    private readonly store: SimFlowStore,
    private readonly executors: { runNode: NodeExecutorFn; prepareHumanGate?: (run: WorkflowRunRow, node: WorkflowNodeSpec, envelope: HandoffEnvelope, signal: AbortSignal) => Promise<void>; runArtifactsBaseDir: (run: WorkflowRunRow) => string },
    private readonly router: EdgeRouter,
    private readonly decisions: DecisionCoordinator,
    private readonly clarification: ClarificationCoordinator,
    private readonly emit: (runId: string, kind: string, payload: Record<string, unknown>) => void,
  ) {}

  failExecution(exec: NodeExecutionRow, message: string, stderr?: string, privateTurn = false): void {
    this.store.failExecutionTurn(exec.id);
    const signature = computeErrorSignature(stderr || message);
    const history = privateTurn
      ? []
      : this.store.listRecentFailedErrorSignatures(exec.run_id, exec.generation, 5, exec.id);
    const stagnant = !privateTurn && detectStagnantError(history, signature, 2);
    this.store.updateExecutionState(exec.id, exec.generation, "failed", {
      error: message,
      errorSignature: signature,
      priorErrorSignatures: history.slice(-4),
    });
    if (!privateTurn) {
      const run = this.store.getRun(exec.run_id);
      if (!run || run.status === "exhausted") return;
      const limit = this.router.iterationLimit(run);
      if (exec.iteration >= limit) {
        const input = JSON.parse(exec.input_json) as HandoffEnvelope;
        this.router.exhaustRun(run, exec.iteration, limit, `最后一轮执行失败。 ${message}`, input);
        return;
      }
      this.store.updateRunStatus(exec.run_id, stagnant ? "paused" : "failed");
    }
    this.emit(exec.run_id, stagnant ? "circuit_breaker_tripped" : "node_execution_failed", {
      executionId: exec.id,
      nodeId: exec.node_id,
      signature,
      reason: stagnant ? `连续两次执行失败。${message}` : message,
    });
  }

  async execute(exec: NodeExecutionRow, signal: AbortSignal): Promise<void> {
    const runId = exec.run_id;
    const run = this.store.getRun(runId)!;
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const node = graph.nodes.find((n) => n.id === exec.node_id);
    if (!node) throw new Error("Node missing from graph");

    this.emit(runId, "node_execution_started", {
      executionId: exec.id,
      nodeId: node.id,
      iteration: exec.iteration,
      reviewAttempt: exec.review_attempt,
      generation: exec.generation,
    });

    const incomingEnvelope = JSON.parse(exec.input_json) as HandoffEnvelope;
    const privateTurn = incomingEnvelope.metadata?.privateMessage === true;

    if (!privateTurn && node.type === "control.human_gate") {
      await this.executors.prepareHumanGate?.(run, node, incomingEnvelope, signal);
      signal.throwIfAborted();
      this.decisions.suspendForHumanGate(run, node, exec, incomingEnvelope);
      return;
    }

    const root = this.executors.runArtifactsBaseDir(run);
    const baseDir = exec.generation === 1 ? root : join(root, `generation_${exec.generation}`);
    const artifactsDir = join(baseDir, `iter_${String(exec.iteration).padStart(2, "0")}`, exec.id);

    let turnPrep:
      | { turnId: string; fromSeq: number; toSeq: number; consensusVersion: number; deltaMessages: RoomMessage[] }
      | undefined;
    if (node.type.startsWith("agent.")) {
      turnPrep = this.store.prepareAgentTurnWithRoomDelta({
        runId,
        nodeId: node.id,
        executionId: exec.id,
        iteration: exec.iteration,
        promptSummary: incomingEnvelope.summary,
      });
    }

    const outcome = await this.executors.runNode({
      run,
      node,
      execution: exec,
      incomingEnvelope,
      roomDelta: turnPrep?.deltaMessages ?? [],
      roomSeqTo: turnPrep?.toSeq,
      consensusVersion: run.consensus_version,
      artifactsDir,
      signal,
    });

    const latestRun = this.store.getRun(runId)!;
    if (latestRun.generation !== exec.generation) {
      this.emit(runId, "stale_execution_ignored", {
        executionId: exec.id,
        execGeneration: exec.generation,
        currentGeneration: latestRun.generation,
      });
      return;
    }

    signal.throwIfAborted();
    if (!outcome.ok && !outcome.recoverableSimFailure && !outcome.recoverableFailure) {
      this.failExecution(exec, outcome.errorMessage ?? outcome.summary, outcome.errorStderr, privateTurn);
      return;
    }

    if (turnPrep) {
      this.store.confirmAgentTurnDelivered({
        turnId: turnPrep.turnId,
        status: "done",
        responseText: outcome.responseText ?? outcome.summary,
        externalTurnId: outcome.externalTurnId,
        commitSha: outcome.commitSha,
      });
    }

    let specPath = incomingEnvelope.specPath;
    if (!privateTurn && node.role === "architect" && outcome.specContent) {
      specPath =
        graph.nodes.filter((n) => n.role === "architect").length === 1
          ? join(baseDir, "specs", `spec_v${exec.iteration}.md`)
          : join(artifactsDir, "spec.md");
      atomicWriteFile(specPath, outcome.specContent);
    }

    let simPassed: boolean | null = null;
    let recordedSimId: string | undefined;
    let reportStatus = outcome.reportStatus;
    let runnerStatus = outcome.runnerStatus;
    let simHistoryPath: string | undefined;
    if (node.type === "sim.mujoco") {
      const simRecorded = this.recordSimulationOutcome(run, graph, node, exec, incomingEnvelope, outcome, baseDir);
      simPassed = simRecorded.simPassed;
      recordedSimId = simRecorded.simIterationId;
      reportStatus = simRecorded.reportStatus;
      runnerStatus = simRecorded.runnerStatus;
      simHistoryPath = simRecorded.historyPath;
    }

    const outgoingEnvelope: HandoffEnvelope = {
      fromNodeId: node.id,
      portType: this.router.inferPrimaryOutputPort(node),
      iteration: exec.iteration,
      generation: exec.generation,
      consensusVersion: run.consensus_version,
      commitSha: outcome.commitSha ?? incomingEnvelope.commitSha,
      specPath,
      summary: outcome.summary,
      metadata: { agentOutputPath: outcome.artifacts?.at(-1)?.endsWith("/response.md") ? outcome.artifacts.at(-1) : undefined },
      review: outcome.review ?? incomingEnvelope.review,
      check: outcome.check ?? incomingEnvelope.check,
      human: outcome.human ?? incomingEnvelope.human,
      report: outcome.report ?? (node.type === "sim.mujoco" ? undefined : incomingEnvelope.report),
      simIterationId: recordedSimId ?? (node.type === "sim.mujoco" ? undefined : incomingEnvelope.simIterationId),
      reportStatus: reportStatus ?? incomingEnvelope.reportStatus,
      runnerStatus: runnerStatus ?? incomingEnvelope.runnerStatus,
      watchdog: outcome.watchdog ?? (node.type === "sim.mujoco" ? undefined : incomingEnvelope.watchdog),
      joinedEnvelopes: node.type === "control.join" ? incomingEnvelope.joinedEnvelopes : undefined,
      artifacts: Array.from(new Set([...(outcome.artifacts ?? []), ...[specPath, simHistoryPath].filter((path) => path !== undefined)])),
    };

    const committed = this.store.updateExecutionState(exec.id, exec.generation, "done", outgoingEnvelope);
    if (!committed) return;

    this.emit(runId, "node_execution_completed", {
      executionId: exec.id,
      nodeId: node.id,
      iteration: exec.iteration,
      summary: outcome.summary,
      simPassed,
      checkPassed: outcome.check?.passed ?? null,
    });

    if (privateTurn) return;
    if (node.role === "architect" || node.type === "sim.mujoco" || node.type === "check.shell") {
      this.clarification.postGroupMessage({
        runId,
        sender: node.role === "architect" ? node.id : "system",
        target: "all",
        kind: node.type === "sim.mujoco" ? "sim_summary" : "milestone",
        content: `[Iter #${exec.iteration}] ${node.label}: ${outcome.summary}`,
        attachments: outgoingEnvelope.artifacts,
      });
    }

    this.router.routeOutgoingEdges(run, graph, node, exec, outgoingEnvelope, simPassed);
  }

  private recordSimulationOutcome(
    run: WorkflowRunRow,
    graph: WorkflowGraphSpec,
    node: WorkflowNodeSpec,
    exec: NodeExecutionRow,
    incomingEnvelope: HandoffEnvelope,
    outcome: NodeExecutionOutcome,
    baseDir: string,
  ): {
    simPassed: boolean;
    simIterationId: string;
    reportStatus: "valid" | "invalid" | "missing";
    runnerStatus: "completed" | "timeout" | "error" | "stalled";
    historyPath?: string;
  } {
    const metricSpec = resolveGraphPrimaryMetric(graph, { simNodeId: node.id });
    const passExpr = metricSpec.passExpression;
    const primaryMetric = metricSpec.primaryMetric;
    const direction = metricSpec.direction;
    const report = outcome.report ?? null;
    const reportStatus = outcome.reportStatus ?? (report ? "valid" : "missing");
    const runnerStatus = outcome.runnerStatus ?? (outcome.ok ? "completed" : "error");

    let simPassed = false;
    let gateDiagnostics = outcome.errorMessage ?? report?.diagnostics ?? "";
    const eligible = isEligibleSimReport(report, reportStatus, runnerStatus, primaryMetric, passExpr);
    if (eligible) {
      if (passExpr) {
        const evalRes = evaluateSafeCondition(passExpr, { report });
        if (evalRes.ok) simPassed = evalRes.value;
        else {
          simPassed = false;
          gateDiagnostics = `门控条件求值失败 (${evalRes.code}): ${evalRes.message}`;
        }
      } else {
        simPassed = true;
      }
    }

    const rawMetricVal = report?.metrics?.[primaryMetric] ?? null;
    const prevSims = this.store.listSimIterations(run.id);
    const attempt = prevSims.filter((s) => s.generation === exec.generation && s.iteration === exec.iteration).length + 1;

    const recordedSim = this.store.recordSimIteration({
      runId: run.id,
      executionId: exec.id,
      generation: exec.generation,
      iteration: exec.iteration,
      attempt,
      commitSha: outcome.commitSha ?? incomingEnvelope.commitSha ?? "HEAD",
      manifest: {
        ...(outcome.manifest ?? { consensusVersion: run.consensus_version }),
        eligible,
        metricDirection: direction,
        ...(report?.seed_batch ? { seedBatch: report.seed_batch } : {}),
        ...(outcome.watchdog ? { watchdog: outcome.watchdog } : {}),
      },
      runnerStatus,
      reportStatus,
      passed: reportStatus === "valid" ? simPassed : null,
      exploded: report ? report.exploded : null,
      primaryMetricName: primaryMetric,
      primaryMetricValue: typeof rawMetricVal === "number" ? rawMetricVal : null,
      metrics: report?.metrics ?? null,
      videoPath: report?.artifacts?.video ?? null,
      plots: report?.artifacts?.plots ?? [],
      keyframes: report?.artifacts?.keyframes ?? [],
      diagnostics: gateDiagnostics || null,
    });

    const history = buildSimConvergenceSummary({
      rows: this.store.listSimIterations(run.id),
      generation: exec.generation,
      primaryMetric,
      direction,
      triggerSimIterationId: recordedSim.id,
    });
    if (eligible && typeof rawMetricVal === "number") {
      const best = history.bestCandidate;
      const currentIteration = this.store.getRun(run.id)?.current_iteration ?? exec.iteration;
      if (best) this.store.updateRunIteration(run.id, currentIteration, best.iteration, best.simIterationId);
    }

    const historyPath = join(baseDir, "summary_history.json");
    try {
      atomicWriteFile(historyPath, JSON.stringify(history.historyPayload, null, 2) + "\n");
    } catch (error) {
      this.emit(run.id, "artifact_export_failed", {
        executionId: exec.id,
        path: historyPath,
        reason: error instanceof Error ? error.message : String(error),
      });
      return { simPassed, simIterationId: recordedSim.id, reportStatus, runnerStatus };
    }
    return { simPassed, simIterationId: recordedSim.id, reportStatus, runnerStatus, historyPath };
  }
}
