import { NodeRunner } from "./node-runner.js";
import { randomUUID } from "node:crypto";
import {
  resolveEffectivePermissionPolicy,
  type EarlyStopPauseRecord,
  type NodeExecutionRow,
  type SimFlowStore,
  type WorkflowRunRow,
} from "@simflow/db";
import type {
  CheckResult,
  HandoffEnvelope,
  HumanDecision,
  ReviewVerdict,
  RoomMessage,
  RoomSender,
  RoomTarget,
  SimReport,
  SimWatchdogSummary,
  WorkflowGraphSpec,
  WorkflowNodeSpec,
} from "@simflow/protocol";
import { atomicWriteFile, ClarificationCoordinator, type ClarificationExecutorFn } from "./clarification-runner.js";
import { DecisionCoordinator } from "./decision-coordinator.js";
import { EdgeRouter } from "./edge-router.js";
import { validateWorkflowGraph } from "./graph-validator.js";
import { matchesEdge, parseJsonRecord } from "./join-merger.js";

export { atomicWriteFile, type ClarificationExecutorFn };

export interface NodeExecutionContext {
  run: WorkflowRunRow;
  node: WorkflowNodeSpec;
  execution: NodeExecutionRow;
  incomingEnvelope: HandoffEnvelope;
  roomDelta: RoomMessage[];
  roomSeqTo?: number;
  consensusVersion: number;
  artifactsDir: string;
  signal: AbortSignal;
}

export interface NodeExecutionOutcome {
  ok: boolean;
  summary: string;
  specContent?: string;
  responseText?: string;
  externalTurnId?: string;
  commitSha?: string;
  review?: ReviewVerdict;
  check?: CheckResult;
  human?: HumanDecision;
  report?: SimReport | null;
  reportStatus?: "valid" | "invalid" | "missing";
  runnerStatus?: "completed" | "timeout" | "error" | "stalled";
  watchdog?: SimWatchdogSummary;
  artifacts?: string[];
  errorMessage?: string;
  errorStderr?: string;
  recoverableSimFailure?: boolean;
  recoverableFailure?: boolean;
  manifest?: Record<string, unknown>;
}

export type NodeExecutorFn = (ctx: NodeExecutionContext) => Promise<NodeExecutionOutcome>;

/**
 * Durable Cyclic Workflow & Shared Group-Chat Orchestration Engine (§4, §5, §8.1):
 * - Append-only shared room + two-phase per-node cursor sync
 * - Idempotent activation_key node executions + generation fencing + bounded concurrency
 * - Atomic single-winner breakpoint & human-gate decisions
 * - Strict `review_retry` vs `iteration_feedback` routing + error/patience circuit breakers
 */
export class WorkflowEngine {
  private stopping = false;
  private activeLoopRuns = new Set<string>();
  private activeExecutions = new Map<string, Map<string, AbortController>>();
  private readonly router: EdgeRouter;
  private readonly clarification: ClarificationCoordinator;
  private readonly nodeRunner: NodeRunner;
  private readonly decisions: DecisionCoordinator;

  constructor(
    private readonly store: SimFlowStore,
    private readonly executors: {
      runNode: NodeExecutorFn;
      prepareHumanGate?: (run: WorkflowRunRow, node: WorkflowNodeSpec, envelope: HandoffEnvelope, signal: AbortSignal) => Promise<void>;
      runClarification?: ClarificationExecutorFn;
      runArtifactsBaseDir: (run: WorkflowRunRow) => string;
      onEvent?: (runId: string, seq: number, kind: string, payload: Record<string, unknown>) => void;
    },
  ) {
    const emit = this.emit.bind(this);
    this.clarification = new ClarificationCoordinator(store, {
      runArtifactsBaseDir: executors.runArtifactsBaseDir,
      runClarification: executors.runClarification,
      emit,
      cancelRunForReplan: (runId) => this.cancelRun(runId, "aligning"),
    });
    this.router = new EdgeRouter(store, emit, (runId, content, attachments) => {
      this.postGroupMessage({ runId, sender: "system", target: "all", kind: "milestone", content, attachments });
    });
    this.decisions = new DecisionCoordinator(store, this.router, emit, (input) => this.postGroupMessage(input));
    this.nodeRunner = new NodeRunner(store, executors, this.router, this.decisions, this.clarification, emit);
  }

  private emit(runId: string, kind: string, payload: Record<string, unknown>): void {
    const ev = this.store.appendRunEvent(runId, kind, payload);
    this.executors.onEvent?.(runId, ev.seq, ev.kind, ev.payload);
  }

  stop(): void {
    this.stopping = true;
    for (const group of this.activeExecutions.values()) {
      for (const controller of group.values()) controller.abort(new Error("后台正在关闭"));
    }
  }

  cancelRun(runId: string, status: "aligning" | "cancelled" = "cancelled"): number {
    if (!this.store.getRun(runId)) throw new Error("找不到该运行");
    const generation = this.store.bumpRunGeneration(runId, status);
    const activeMap = this.activeExecutions.get(runId);
    if (activeMap) {
      const err = new Error(status === "aligning" ? "重新规划" : "运行已取消");
      for (const controller of activeMap.values()) controller.abort(err);
    }
    if (status === "cancelled") this.emit(runId, "workflow_cancelled", { generation });
    return generation;
  }

  retryExecution(runId: string, executionId: string): { ok: boolean; executionId?: string; error?: string } {
    const retried = this.store.retryNodeExecution(runId, executionId);
    if (!retried) {
      return { ok: false, error: "仅支持对当前代中失败或中断的节点执行单步重试。" };
    }
    this.emit(runId, "node_execution_retried", {
      executionId: retried.id,
      nodeId: retried.node_id,
      iteration: retried.iteration,
      generation: retried.generation,
    });
    return { ok: true, executionId: retried.id };
  }

  flushTranscripts(runId?: string): Promise<void> {
    return this.clarification.flushTranscripts(runId);
  }

  pauseWorkflow(runId: string): void {
    if (this.store.getRun(runId)?.status !== "running") return;
    this.store.updateRunStatus(runId, "paused");
    this.emit(runId, "workflow_paused", {});
  }

  enqueuePrivateTurn(runId: string, nodeId: string, text: string): void {
    const run = this.store.getRun(runId);
    if (!run || !["aligning", "running", "paused"].includes(run.status)) {
      throw new Error("当前运行无法接收私聊");
    }
    if (!this.store.getNodeSession(runId, nodeId)) throw new Error("找不到该 Agent 节点");
    const iteration = Math.max(1, run.current_iteration);
    const done = this.store.listExecutions(runId).reverse().find((execution) => execution.state === "done" && execution.result_json);
    const prior = done ? (JSON.parse(done.result_json!) as HandoffEnvelope) : undefined;
    const envelope: HandoffEnvelope = {
      fromNodeId: "__private__",
      portType: "goal",
      iteration,
      generation: run.generation,
      consensusVersion: run.consensus_version,
      summary: text,
      artifacts: prior?.artifacts ?? [],
      commitSha: prior?.commitSha,
      metadata: { privateMessage: true },
    };
    this.store.enqueueNodeExecution({
      runId,
      activationKey: `private:${randomUUID()}`,
      nodeId,
      iteration,
      generation: run.generation,
      inputPayload: envelope,
    });
    this.emit(runId, "private_turn_queued", { nodeId });
  }

  postGroupMessage(input: {
    runId: string;
    sender: RoomSender;
    target: RoomTarget;
    content: string;
    kind?: RoomMessage["kind"];
    attachments?: string[];
    steeringMode?: "replan_now" | "defer_next_iteration";
  }): RoomMessage {
    return this.clarification.postGroupMessage(input);
  }

  runClarificationRound(
    runId: string,
    target: RoomTarget,
    signal?: AbortSignal,
    addressedSeq?: number,
  ): Promise<RoomMessage[]> {
    return this.clarification.runClarificationRound(runId, target, signal, addressedSeq);
  }

  crystallizeConsensus(runId: string, consensusMarkdown: string): { version: number; path: string } {
    return this.clarification.crystallizeConsensus(runId, consensusMarkdown);
  }

  releaseBreakpoint(decisionId: string, editedEnvelope?: HandoffEnvelope): { released: boolean; executionId?: string } {
    return this.decisions.releaseBreakpoint(decisionId, editedEnvelope);
  }

  resolveHumanGate(
    decisionId: string,
    input: { action: "approve" | "reject" | "abort"; comment?: string },
  ): { resolved: boolean; action?: "approve" | "reject" | "abort" } {
    return this.decisions.resolveHumanGate(decisionId, input);
  }

  startWorkflow(runId: string): { ok: boolean; errors?: string[] } {
    return this.store.db.transaction(() => this.startOrResume(runId))();
  }

  settleRunsOverIterationLimit(): void {
    for (const run of this.store.listRuns()) this.settleRunOverIterationLimit(run);
  }

  private settleRunOverIterationLimit(run: WorkflowRunRow): boolean {
    const limit = this.router.iterationLimit(run);
    if (run.current_iteration <= limit || !["aligning", "running", "paused", "failed"].includes(run.status)) return false;
    this.router.exhaustRun(run, run.current_iteration, limit, `此运行在启用 ${limit} 轮上限前已开始第 ${run.current_iteration} 轮，后续步骤已停止。`);
    return true;
  }

  private startOrResume(runId: string): { ok: boolean; errors?: string[] } {
    let run = this.store.getRun(runId);
    if (!run) return { ok: false, errors: [`Run not found: ${runId}`] };
    if (this.settleRunOverIterationLimit(run)) return { ok: true };
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const validation = validateWorkflowGraph(graph);
    if (!validation.ok) return validation;

    if (run.status === "running") return { ok: true };
    let goal = "启动工作流执行";
    if (["awaiting_merge", "completed", "exhausted"].includes(run.status)) {
      const firstSeq = this.store.firstFollowUpRoomSeq(runId);
      if (firstSeq === null) return { ok: false, errors: ["请先在群聊中说明本次追加的需求。"] };
      const messages = this.store.listRoomMessages(runId, firstSeq - 1);
      const transcript = messages.map((message) => `[#${message.seq} ${message.sender}] ${message.content}`).join("\n\n");
      goal = `在当前工作树已有成果上执行群聊 #${firstSeq} 起的新需求：${messages[0]!.content}`;
      this.crystallizeConsensus(runId, `# 本轮追加需求与讨论\n\n${transcript}\n`);
      this.store.bumpRunGeneration(runId, "aligning");
      this.store.updateRunIteration(runId, 0, null);
      run = this.store.getRun(runId)!;
    }

    if (run.status === "paused") {
      const pending = this.store.listPendingDecisions(runId);
      if (pending.some((decision) => decision.kind === "breakpoint" || decision.kind === "human_gate")) {
        return { ok: false, errors: ["请先处理待放行的断点或人工审批节点。"] };
      }
      const generation = run.generation;
      const earlyStopPause = parseJsonRecord<EarlyStopPauseRecord>(run.early_stop_pause_json);
      if (earlyStopPause && earlyStopPause.generation === generation) {
        const gateExec = this.store.getExecution(earlyStopPause.gateExecutionId);
        if (gateExec && gateExec.generation === generation && gateExec.result_json) {
          const envelope = JSON.parse(gateExec.result_json) as HandoffEnvelope;
          const gate = graph.nodes.find((node) => node.id === earlyStopPause.gateNodeId);
          const limit = this.router.iterationLimit(run, gate);
          if (gateExec.iteration >= limit) {
            this.router.exhaustRun(run, gateExec.iteration, limit, `已达 ${limit} 轮上限，验收未通过。`, envelope);
            return { ok: true };
          }
          const gateScope = {
            report: envelope.report,
            review: envelope.review,
            check: envelope.check,
            human: envelope.human,
            iteration: gateExec.iteration,
            gate: { passed: false },
          };
          const fbEdges = graph.edges.filter(
            (edge) =>
              edge.source === earlyStopPause.gateNodeId &&
              edge.kind === "iteration_feedback" &&
              matchesEdge(edge, gateScope),
          );
          if (fbEdges.length === 0) return { ok: false, errors: ["门控未通过，图中没有匹配的反馈边"] };
          const nextIter = gateExec.iteration + 1;
          this.store.setEarlyStopPause(runId, null);
          this.store.setEarlyStopAck(runId, {
            generation,
            acknowledgedSampleCount: earlyStopPause.sampleCountAtPause,
            acknowledgedSimIterationId: earlyStopPause.lastSimIterationId,
          });
          this.store.advanceRunIteration(runId, generation, nextIter);
          this.store.updateRunStatus(runId, "running");
          const refreshedRun = this.store.getRun(runId)!;
          for (const edge of fbEdges) this.router.dispatchEdge(refreshedRun, edge, gateExec, envelope, nextIter, 0);
          this.emit(runId, "workflow_resumed", {
            generation,
            resumedFromEarlyStop: true,
            nextIteration: nextIter,
            gateExecutionId: gateExec.id,
          });
          return { ok: true };
        }
        this.store.setEarlyStopPause(runId, null);
      }
      const ready = this.store
        .listExecutions(runId)
        .some((execution) => execution.generation === generation && ["ready", "running", "waiting"].includes(execution.state));
      if (ready) {
        this.store.updateRunStatus(runId, "running");
        this.emit(runId, "workflow_resumed", { generation });
        return { ok: true };
      }
    }

    if (["failed", "cancelled", "paused"].includes(run.status)) {
      this.store.bumpRunGeneration(runId, "aligning");
      run = this.store.getRun(runId)!;
    }

    const startIteration = Math.max(1, run.current_iteration || 1);
    this.store.updateRunIteration(runId, startIteration);
    this.store.updateRunStatus(runId, "running");

    const entryEnvelope: HandoffEnvelope = {
      fromNodeId: "__start__",
      portType: "goal",
      iteration: startIteration,
      generation: run.generation,
      consensusVersion: run.consensus_version,
      summary: goal,
      artifacts: run.consensus_md_path ? [run.consensus_md_path] : [],
    };

    const activationKey = `gen:${run.generation}:iter:${startIteration}:rev:0:entry:${graph.entryNodeId}`;
    this.store.enqueueNodeExecution({
      runId,
      activationKey,
      nodeId: graph.entryNodeId,
      iteration: startIteration,
      reviewAttempt: 0,
      generation: run.generation,
      inputPayload: entryEnvelope,
    });

    this.emit(runId, "workflow_started", { iteration: startIteration, generation: run.generation });
    return { ok: true };
  }

  private claimEligibleExecution(runId: string): NodeExecutionRow | undefined {
    if (this.stopping) return undefined;
    const run = this.store.getRun(runId);
    if (!run || this.settleRunOverIterationLimit(run)) return undefined;
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const project = this.store.getProject(run.project_id);
    const policy = resolveEffectivePermissionPolicy(run, project);
    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    const maxConcurrent = graph.maxConcurrency ?? 4;
    const isWritable = (nodeId: string): boolean => {
      const node = nodeMap.get(nodeId);
      if (!node || !node.type.startsWith("agent.")) return false;
      if (policy === "role_read_only" && (node.role === "architect" || (node.role === "reviewer" && node.config.mode !== "refactor"))) {
        return false;
      }
      if (graph.worktreeMode === "per_dev_branch") return false;
      return true;
    };
    return this.store.claimNextReadyExecution(runId, { maxConcurrent, isWritable });
  }

  private runClaimedExecution(exec: NodeExecutionRow): Promise<void> {
    const runId = exec.run_id;
    const controller = new AbortController();
    let activeMap = this.activeExecutions.get(runId);
    if (!activeMap) {
      activeMap = new Map();
      this.activeExecutions.set(runId, activeMap);
    }
    activeMap.set(exec.id, controller);

    return this.nodeRunner.execute(exec, controller.signal)
      .catch((error) => {
        const current = this.store.getRun(runId);
        if (!this.stopping && current?.generation === exec.generation) {
          const envelope = JSON.parse(exec.input_json) as HandoffEnvelope;
          this.nodeRunner.failExecution(
            exec,
            error instanceof Error ? error.message : String(error),
            undefined,
            envelope.metadata?.privateMessage === true,
          );
        }
      })
      .finally(() => {
        const map = this.activeExecutions.get(runId);
        if (map?.get(exec.id) === controller) {
          map.delete(exec.id);
          if (map.size === 0) this.activeExecutions.delete(runId);
        }
      });
  }

  async stepOnce(runId: string): Promise<boolean> {
    const exec = this.claimEligibleExecution(runId);
    if (!exec) return false;
    await this.runClaimedExecution(exec);
    return true;
  }

  async runUntilBlocked(runId: string, maxSteps?: number): Promise<void> {
    if (this.activeLoopRuns.has(runId)) return;
    this.activeLoopRuns.add(runId);
    const inFlight = new Set<Promise<void>>();
    try {
      let started = 0;
      while (true) {
        const run = this.store.getRun(runId);
        if (run && ["running", "aligning", "paused"].includes(run.status)) {
          while (maxSteps === undefined || started < maxSteps) {
            const current = this.store.getRun(runId);
            if (!current || !["running", "aligning", "paused"].includes(current.status)) break;
            const exec = this.claimEligibleExecution(runId);
            if (!exec) break;
            started += 1;
            const task = this.runClaimedExecution(exec).finally(() => {
              inFlight.delete(task);
            });
            inFlight.add(task);
            if (started % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        if (inFlight.size === 0) break;
        await Promise.race(inFlight);
      }
    } finally {
      if (inFlight.size > 0) await Promise.allSettled(inFlight);
      this.activeLoopRuns.delete(runId);
    }
  }
}
