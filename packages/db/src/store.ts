import Database from "better-sqlite3";
import type {
  HandoffEnvelope,
  NodeExecutionState,
  PermissionPolicy,
  RoomMessage,
  RoomMessageKind,
  RoomSender,
  RoomTarget,
  RunEventEnvelope,
  RunStatus,
  WorkflowGraphSpec,
} from "@simflow/protocol";
import { runSchemaMigrations } from "./migrations.js";
import { ExecutionsDecisionsRepository } from "./repositories/executions-decisions-repo.js";
import { ProjectsRunsRepository } from "./repositories/projects-runs-repo.js";
import { RoomTurnsRepository } from "./repositories/room-turns-repo.js";
import { WorkspaceRepository } from "./repositories/workspace-repo.js";
import { SimLeasesRepository } from "./repositories/sim-leases-repo.js";
import type {
  AgentTurnRow,
  EarlyStopAckRecord,
  EarlyStopPauseRecord,
  NodeExecutionRow,
  NodeSessionRow,
  PendingDecisionRow,
  ProjectRow,
  SimIterationRow,
  WorkflowRunRow,
} from "./types.js";

export * from "./types.js";

export class SimFlowStore {
  public readonly db: Database.Database;
  readonly workspace: WorkspaceRepository;
  private readonly projectsRuns: ProjectsRunsRepository;
  private readonly roomTurns: RoomTurnsRepository;
  private readonly execDecisions: ExecutionsDecisionsRepository;
  private readonly simLeases: SimLeasesRepository;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    runSchemaMigrations(this.db, dbPath);

    this.workspace = new WorkspaceRepository(this.db);
    this.projectsRuns = new ProjectsRunsRepository(this.db);
    const getRun = (id: string) => this.projectsRuns.getRun(id);
    this.roomTurns = new RoomTurnsRepository(this.db, getRun);
    this.execDecisions = new ExecutionsDecisionsRepository(this.db, getRun);
    this.simLeases = new SimLeasesRepository(this.db);
  }

  close(): void {
    this.db.close();
  }

  // Projects & Runs
  upsertProject(input: {
    id?: string;
    name: string;
    repoPath: string;
    condaEnv?: string | null;
    defaultSimConfig?: string | null;
    permissionPolicy?: PermissionPolicy | null;
  }): ProjectRow {
    return this.projectsRuns.upsertProject(input);
  }
  getProject(id: string): ProjectRow | undefined {
    return this.projectsRuns.getProject(id);
  }
  listProjects(): ProjectRow[] {
    return this.projectsRuns.listProjects();
  }
  createRun(input: {
    id?: string;
    projectId: string;
    title: string;
    worktreePath: string;
    branchName: string;
    baseSha?: string | null;
    permissionPolicy?: PermissionPolicy | null;
    workflow: WorkflowGraphSpec;
    maxIterations?: number;
  }): WorkflowRunRow {
    return this.projectsRuns.createRun(input);
  }
  getRun(id: string): WorkflowRunRow | undefined {
    return this.projectsRuns.getRun(id);
  }
  listRuns(projectId?: string): WorkflowRunRow[] {
    return this.projectsRuns.listRuns(projectId);
  }
  updateRunStatus(runId: string, status: RunStatus): void {
    this.projectsRuns.updateRunStatus(runId, status);
  }
  updateRunPermissionPolicy(runId: string, policy: PermissionPolicy | null): void {
    this.projectsRuns.updateRunPermissionPolicy(runId, policy);
  }
  deleteRunRecords(runId: string): void {
    this.projectsRuns.deleteRunRecords(runId);
  }
  updateRunIteration(
    runId: string,
    iteration: number,
    bestIteration?: number | null,
    bestSimIterationId?: string | null,
  ): void {
    this.projectsRuns.updateRunIteration(runId, iteration, bestIteration, bestSimIterationId);
  }
  setEarlyStopPause(runId: string, pause: EarlyStopPauseRecord | null): void {
    this.projectsRuns.setEarlyStopPause(runId, pause);
  }
  setEarlyStopAck(runId: string, ack: EarlyStopAckRecord | null): void {
    this.projectsRuns.setEarlyStopAck(runId, ack);
  }
  advanceRunIteration(runId: string, generation: number, nextIteration: number): void {
    this.projectsRuns.advanceRunIteration(runId, generation, nextIteration);
  }
  updateRunWorkflow(runId: string, workflow: WorkflowGraphSpec): void {
    this.projectsRuns.updateRunWorkflow(runId, workflow);
  }
  registerGraphAgents(runId: string, graph: WorkflowGraphSpec): void {
    this.projectsRuns.registerGraphAgents(runId, graph);
  }
  bumpConsensusVersion(runId: string, consensusMdPath: string): number {
    return this.projectsRuns.bumpConsensusVersion(runId, consensusMdPath);
  }
  bumpRunGeneration(runId: string, nextStatus: RunStatus = "paused"): number {
    return this.projectsRuns.bumpRunGeneration(runId, nextStatus);
  }
  recoverInterruptedRuns(): void {
    this.projectsRuns.recoverInterruptedRuns();
  }

  // Node Sessions, Room & Turns
  getNodeSession(runId: string, nodeId: string): NodeSessionRow | undefined {
    return this.roomTurns.getNodeSession(runId, nodeId);
  }
  listNodeSessions(runId: string): NodeSessionRow[] {
    return this.roomTurns.listNodeSessions(runId);
  }
  updateNodeSessionModel(
    runId: string,
    nodeId: string,
    modelId: string,
    effort: string | null,
    runtime?: NodeSessionRow["runtime"],
  ): void {
    this.roomTurns.updateNodeSessionModel(runId, nodeId, modelId, effort, runtime);
  }
  bindExternalSessionId(runId: string, nodeId: string, externalSessionId: string, runtime?: NodeSessionRow["runtime"]): void {
    this.roomTurns.bindExternalSessionId(runId, nodeId, externalSessionId, runtime);
  }
  appendRoomMessage(input: {
    runId: string;
    sender: RoomSender;
    target: RoomTarget;
    kind: RoomMessageKind;
    content: string;
    attachments?: string[];
    deferredForNextIteration?: boolean;
  }): RoomMessage {
    return this.roomTurns.appendRoomMessage(input);
  }
  firstFollowUpRoomSeq(runId: string): number | null {
    return this.roomTurns.firstFollowUpRoomSeq(runId);
  }
  listRoomMessages(runId: string, afterSeq = 0, maxSeq?: number): RoomMessage[] {
    return this.roomTurns.listRoomMessages(runId, afterSeq, maxSeq);
  }
  prepareAgentTurnWithRoomDelta(input: {
    runId: string;
    nodeId: string;
    executionId?: string | null;
    iteration: number;
    promptSummary: string;
    promptRef?: string | null;
    ignoreDeferredCeiling?: boolean;
    maxRoomSeq?: number;
  }): { turnId: string; fromSeq: number; toSeq: number; consensusVersion: number; deltaMessages: RoomMessage[] } {
    return this.roomTurns.prepareAgentTurnWithRoomDelta(input);
  }
  confirmAgentTurnDelivered(input: {
    turnId: string;
    externalTurnId?: string | null;
    status?: "running" | "done" | "failed" | "interrupted";
    responseText?: string;
    reasoningSummary?: string;
    toolCalls?: unknown[];
    diffPatch?: string;
    commitSha?: string;
  }): void {
    this.roomTurns.confirmAgentTurnDelivered(input);
  }
  markAgentTurnUnknownOrFailed(turnId: string, status: "interrupted" | "failed"): void {
    this.roomTurns.markAgentTurnUnknownOrFailed(turnId, status);
  }
  failExecutionTurn(executionId: string): void {
    this.roomTurns.failExecutionTurn(executionId);
  }
  listAgentTurns(runId: string, nodeId?: string): AgentTurnRow[] {
    return this.roomTurns.listAgentTurns(runId, nodeId);
  }

  // Executions, Join Slots & Pending Decisions
  enqueueNodeExecution(input: {
    runId: string;
    activationKey: string;
    nodeId: string;
    iteration: number;
    reviewAttempt?: number;
    generation: number;
    inputPayload: unknown;
  }): { created: boolean; execution: NodeExecutionRow } {
    return this.execDecisions.enqueueNodeExecution(input);
  }
  claimNextReadyExecution(
    runId: string,
    opts?: {
      maxConcurrent?: number;
      isWritable?: (nodeId: string) => boolean;
      disallowSameNodeConcurrent?: boolean;
    },
  ): NodeExecutionRow | undefined {
    return this.execDecisions.claimNextReadyExecution(runId, opts);
  }
  retryNodeExecution(runId: string, executionId: string): NodeExecutionRow | undefined {
    return this.execDecisions.retryNodeExecution(runId, executionId);
  }
  listRecentFailedErrorSignatures(runId: string, generation: number, limit = 5, currentExecutionId?: string): string[] {
    return this.execDecisions.listRecentFailedErrorSignatures(runId, generation, limit, currentExecutionId);
  }
  pendingJoinSlots(runId: string, generation: number) {
    return this.execDecisions.pendingJoinSlots(runId, generation);
  }

  recordJoinArrival(input: {
    runId: string;
    joinKey: string;
    sourceEdgeId: string;
    sourceExecutionId: string;
    envelope: HandoffEnvelope;
  }): { arrivedCount: number; slots: Array<{ sourceEdgeId: string; sourceExecutionId: string; envelope: HandoffEnvelope }> } {
    return this.execDecisions.recordJoinArrival(input);
  }
  getExecution(executionId: string): NodeExecutionRow | undefined {
    return this.execDecisions.getExecution(executionId);
  }
  listExecutions(runId: string): NodeExecutionRow[] {
    return this.execDecisions.listExecutions(runId);
  }
  updateExecutionState(
    executionId: string,
    expectedGeneration: number,
    state: NodeExecutionState,
    result?: unknown,
  ): boolean {
    return this.execDecisions.updateExecutionState(executionId, expectedGeneration, state, result);
  }
  createPendingDecision(input: {
    executionId: string;
    kind: "breakpoint" | "approval" | "human_gate";
    requestKey: string;
    payload: unknown;
  }): { created: boolean; decision: PendingDecisionRow } {
    return this.execDecisions.createPendingDecision(input);
  }
  resolvePendingDecision(
    decisionId: string,
    decisionPayload: unknown,
  ): { won: boolean; decision?: PendingDecisionRow } {
    return this.execDecisions.resolvePendingDecision(decisionId, decisionPayload);
  }
  markDecisionDelivered(decisionId: string): void {
    this.execDecisions.markDecisionDelivered(decisionId);
  }
  getDecision(decisionId: string): PendingDecisionRow | undefined {
    return this.execDecisions.getDecision(decisionId);
  }
  expireDecision(decisionId: string): void {
    this.execDecisions.expireDecision(decisionId);
  }
  expireApprovalsByEpochPrefix(prefix: string): number {
    return this.execDecisions.expireApprovalsByEpochPrefix(prefix);
  }
  listPendingDecisions(runId?: string): PendingDecisionRow[] {
    return this.execDecisions.listPendingDecisions(runId);
  }

  // Worktree Leases, Sim Iterations & Run Events
  acquireWorktreeLease(
    worktreePath: string,
    ownerExecutionId: string,
    ttlMs = 60_000,
    now = Date.now(),
  ): { acquired: boolean; fencingToken?: number; currentOwner?: string | null; expiredOwner?: string | null } {
    return this.simLeases.acquireWorktreeLease(worktreePath, ownerExecutionId, ttlMs, now);
  }
  renewWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken: number, ttlMs = 60_000): boolean {
    return this.simLeases.renewWorktreeLease(worktreePath, ownerExecutionId, fencingToken, ttlMs);
  }
  verifyWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken: number): boolean {
    return this.simLeases.verifyWorktreeLease(worktreePath, ownerExecutionId, fencingToken);
  }
  releaseWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken?: number): boolean {
    return this.simLeases.releaseWorktreeLease(worktreePath, ownerExecutionId, fencingToken);
  }
  recordSimIteration(input: Parameters<SimLeasesRepository["recordSimIteration"]>[0]): SimIterationRow {
    return this.simLeases.recordSimIteration(input);
  }
  getSimIteration(simIterationId: string): SimIterationRow | undefined {
    return this.simLeases.getSimIteration(simIterationId);
  }
  listSimIterations(runId: string): SimIterationRow[] {
    return this.simLeases.listSimIterations(runId);
  }
  appendRunEvent(runId: string, kind: string, payload: Record<string, unknown>): RunEventEnvelope {
    return this.simLeases.appendRunEvent(runId, kind, payload);
  }
  getLastRunEvent(runId: string): RunEventEnvelope | null {
    return this.simLeases.getLastRunEvent(runId);
  }
  listRunEventsAfter(runId: string, afterSeq = 0, limit = -1): RunEventEnvelope[] {
    return this.simLeases.listRunEventsAfter(runId, afterSeq, limit);
  }
}
