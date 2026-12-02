import { z } from "zod";
import { AgentRuntimeSchema, EdgeKindSchema, LocalAgentCliSchema, ModelDescriptorSchema, NodeRoleSchema, NodeTypeSchema, PermissionPolicySchema, WorkflowGraphSchema, WorkflowNodeSchema } from "./types.js";
import { AgentTurnRowSchema, NodeExecutionRowSchema, PendingDecisionRowSchema, ProjectRowSchema, RoomMessageSchema, RunEventSchema, SimIterationRowSchema, WorkflowRunRowSchema } from "./rpc-rows.js";

import { MeetingMessageSchema, WorkspaceEvalSchema, WorkspaceDetailsSchema, WorkspaceEntrySchema, WorkspaceSchema, WorkspaceTeamSchema } from "./workspace.js";

const id = z.string().trim().min(1);
const text = z.string();
const integer = z.number().int().nonnegative();
const flag = z.boolean();
const runtime = AgentRuntimeSchema;
const empty = z.object({});
const run = z.object({ runId: id });
const node = run.extend({ nodeId: id });
const decision = run.extend({ decisionId: id });
const attempt = run.extend({ simIterationId: id.optional() });
const refresh = z.object({ forceRefresh: flag.optional() });
const policy = PermissionPolicySchema.nullable();
const ok = z.object({ ok: flag });
const mode = z.enum(["cumulative", "latest", "iteration"]);
const gateAction = z.enum(["approve", "reject", "abort"]);
const conda = z.object({ condaBin: text.nullable(), envs: z.array(z.object({ name: text, path: text })) });
const models = ModelDescriptorSchema.array();
const files = z.object({ path: text, additions: integer, deletions: integer, binary: flag, status: text }).array();
const position = z.object({ x: z.number().finite(), y: z.number().finite() });

const state = z.object({
  run: WorkflowRunRowSchema, project: ProjectRowSchema, executions: NodeExecutionRowSchema.array(),
  pendingDecisions: PendingDecisionRowSchema.array(), roomMessages: RoomMessageSchema.array(),
  turns: AgentTurnRowSchema.array(), simIterations: SimIterationRowSchema.array(),
  bestSimIterationId: text.nullable(), lastEvent: RunEventSchema.nullable(), hasFollowUp: flag,
});
const diff = z.object({
  mode, fromSha: text.nullable(), toSha: text.nullable(), missingBaseline: flag.optional(),
  message: text.optional(), files, totalAdditions: integer, totalDeletions: integer, patch: text, truncated: flag,
});
const merge = z.discriminatedUnion("dryRun", [
  z.object({ ok: z.literal(true), dryRun: z.literal(true), cleanWorktree: flag, dirtyFiles: text.array(),
    targetBranch: text, targetHeadSha: text, sourceSha: text, hasConflicts: flag, conflictFiles: text.array(),
    conflictDetail: text, affectedFiles: files, alreadyMerged: flag }),
  z.object({ ok: z.literal(true), dryRun: z.literal(false), merged: flag, alreadyMerged: flag,
    mergeCommitSha: text, targetBranch: text, affectedFiles: files }),
]);
// Forms and saved clients may send an empty string to clear optional numeric settings.
const numericEdit = z.union([z.number().finite(), z.string()]).nullish();
const editableConfig = WorkflowNodeSchema.innerType().shape.config.omit({
  model: true, reasoningEffort: true, agentRuntime: true, transport: true, writeScope: true, simConfigPath: true, supportsVision: true,
}).strip().partial();
const graphEdit = editableConfig.extend({
  runId: id,
  timeoutSeconds: numericEdit, maxIterations: numericEdit, maxReviewRetries: numericEdit,
  patience: numericEdit, minImprovementRatio: numericEdit,
  seedCount: numericEdit, seedWorkers: numericEdit,
  seedList: z.union([z.array(z.union([z.number(), z.string()])), z.literal("")]).nullish(),
  watchdogInitialDelaySeconds: numericEdit, watchdogIntervalSeconds: numericEdit,
  watchdogConfidenceThreshold: numericEdit, watchdogNodeId: text.nullish(),
  metricDirection: z.enum(["minimize", "maximize", ""]).nullish(),
  action: z.enum(["addNode", "duplicateNode", "editNode", "setEntry", "removeNode", "connect", "editEdge", "removeEdge"]),
  nodeId: id.optional(), edgeId: id.optional(), presetId: id.optional(), role: NodeRoleSchema.optional(),
  source: id.optional(), target: id.optional(), kind: EdgeKindSchema.optional(), label: text.optional(),
  position: position.optional(), breakpoint: flag.optional(), condition: text.optional(),
});

function method<P extends z.ZodTypeAny, R extends z.ZodTypeAny>(params: P, result: R) {
  return { params, result };
}

const workspace = z.object({ workspaceId: id });
const workspaceTask = workspace.extend({ taskId: id });

export const rpcMethods = {
  "meeting/state": method(z.object({ projectId: id }), z.object({ messages: MeetingMessageSchema.array(), speaker: text.nullable(), live: z.array(z.object({ speaker: text, text, status: text.optional() })).optional() })),
  "meeting/send": method(z.object({ projectId: id, text: id.max(8000), memberIds: id.array().min(1).max(24), requestId: z.string().uuid() }), ok),
  "meeting/stop": method(z.object({ projectId: id }), ok),
  "meeting/handoff": method(z.object({ projectId: id, requireReview: flag.optional(), goal: id.max(4000), through: integer, requestId: z.string().uuid() }), WorkspaceDetailsSchema),
  "workspace/teamPresets": method(empty, z.array(z.object({ name: id, members: WorkspaceTeamSchema.innerType().shape.members, concurrency: integer }))),
  "workspace/savePreset": method(z.object({ name: id.max(100), team: WorkspaceTeamSchema }), ok),
  "workspace/repoProfile": method(z.object({ projectId: id }), z.object({ files: text.array(), recommendedCommand: text })),
  "workspace/team": method(z.object({ projectId: id }), WorkspaceTeamSchema),
  "workspace/saveTeam": method(z.object({ projectId: id, team: WorkspaceTeamSchema }), WorkspaceTeamSchema),
  "workspace/list": method(z.object({ projectId: id }), WorkspaceSchema.array()),
  "workspace/start": method(z.object({
    projectId: id, goal: id.max(16_000), requireReview: flag.default(false), requestId: z.string().uuid(),
  }), WorkspaceDetailsSchema),
  "workspace/state": method(workspace, WorkspaceDetailsSchema),
  "workspace/evaluations": method(workspace, WorkspaceEvalSchema.array()),
  "workspace/selectEvaluation": method(workspace.extend({ evalId: id, expectedCandidateSha: id }), WorkspaceSchema),
  "workspace/evalMedia": method(workspace.extend({ evalId: id, index: integer }), z.object({ path: text, identity: text, mime: z.enum(["image/png", "video/mp4"]) })),
  "workspace/evalImage": method(workspace.extend({ evalId: id, index: integer }), z.object({ dataUrl: text })),
  "workspace/timeline": method(workspace, z.array(z.object({ taskId: id, turnId: id, startedAt: integer, endedAt: integer.nullable(),
    inputTokens: integer.nullable(), outputTokens: integer.nullable() }))),
  "workspace/liveOutput": method(workspaceTask, z.object({ text, thinking: text })),
  "workspace/history": method(workspaceTask.extend({ afterSeq: integer.optional() }), WorkspaceEntrySchema.array()),
  "workspace/send": method(workspaceTask.extend({
    content: id.max(16_000), requestId: id.max(120),
  }), WorkspaceEntrySchema),
  "workspace/approve": method(workspaceTask.extend({ approvalId: id, allow: flag, remember: flag.optional(), instruction: text.trim().max(4000).optional() }), ok),
  "workspace/stop": method(workspaceTask, ok),
  "workspace/resume": method(workspaceTask, ok),
  "workspace/exportBranch": method(workspace.extend({ expectedCandidateSha: id, branch: id, evalId: id.optional() }), z.object({ branch: id, sha: id })),
  "workspace/delete": method(workspace.extend({ confirmedStoppedTasks: z.array(id).optional() }), ok),
  "workspace/diff": method(workspace.extend({ offset: integer.optional(), evalId: id.optional(), taskId: id.optional(), expectedSha: id, filePath: text.optional() }), diff.omit({ mode: true, missingBaseline: true, message: true }).extend({ fromSha: id, toSha: id, nextOffset: integer.optional() })),
  "workspace/previewMerge": method(workspace.extend({ expectedCandidateSha: id }), merge.options[0].omit({ ok: true, dryRun: true }).extend({ canFastForward: flag })),
  "workspace/merge": method(workspace.extend({ expectedCandidateSha: id, confirmation: z.object({ targetHeadSha: id, mode: z.enum(["ff", "three-way"]) }).optional() }), WorkspaceSchema),
  "system/models": method(z.object({ runtime }), models),
  "system/agentClis": method(refresh, z.object({ agents: LocalAgentCliSchema.array(), configPath: text, configError: text.optional() })),
  "system/doctor": method(z.object({ condaEnv: text.optional() }), z.object({
    nodeVersion: text, nodePath: text, gitVersion: text.nullable(), gitMergeTree: flag,
    conda, gl: z.enum(["egl", "osmesa", "none"]), agents: LocalAgentCliSchema.array(), configError: text.optional(),
  })),
  "system/conda": method(refresh, conda),
  "system/refreshEnvCache": method(empty, ok.extend({ conda })),
  "system/capabilities": method(refresh, z.object({ codexModels: models, agyModels: models, conda })),
  "projects/list": method(empty, ProjectRowSchema.array()),
  "projects/upsert": method(z.object({ name: id, repoPath: id, condaEnv: text.nullish(), permissionPolicy: policy.optional() }), ProjectRowSchema),
  "runs/list": method(z.object({ projectId: id.optional() }), WorkflowRunRowSchema.array()),
  "runs/state": method(run, state),
  "runs/create": method(z.object({ projectId: id, title: text.optional(), copyRunId: id.optional(), blank: flag.optional(),
    permissionPolicy: policy.optional(), workflow: WorkflowGraphSchema.optional() }), WorkflowRunRowSchema),
  "runs/setPermissionPolicy": method(run.extend({ permissionPolicy: policy }), ok.extend({ permissionPolicy: policy })),
  "runs/replayEvents": method(run.extend({ afterSeq: integer.optional(), limit: integer.min(1).max(1000).optional() }), RunEventSchema.array()),
  "runs/checkoutCandidate": method(attempt.extend({ candidateLabel: id.optional() }), ok.extend({
    simIterationId: id, generation: integer, iteration: integer, attempt: integer, commitSha: id, branchName: id, worktreePath: id,
  })),
  "runs/diff": method(attempt.extend({ mode: mode.optional(), filePath: text.optional() }), diff),
  "runs/mergeToTarget": method(attempt.extend({ targetSha: id.optional(), dryRun: flag.optional(), confirm: flag.optional(),
    expectedTargetHeadSha: id.optional(), expectedTargetBranch: id.optional() }), merge),
  "runs/simLiveStatus": method(run, z.object({ running: flag, nodeId: id.nullable(), executionId: id.nullable(), iteration: integer.optional(),
    heartbeat: z.record(z.unknown()).nullable(), livePreviewPath: text.nullable(), updatedAt: integer.nullable() })),
  "runs/openMujocoViewer": method(attempt.extend({ modelXmlPath: id.optional() }), ok.extend({ pid: integer.nullable(), xmlPath: id, cwd: id })),
  "runs/delete": method(run, ok.extend({ runId: id, removedWorktrees: text.array() })),
  "runs/pruneArtifacts": method(run.extend({ keepSnapshots: integer.optional(), removeNonBestVideos: flag.optional() }),
    ok.extend({ removedSnapshots: integer, removedVideos: integer, reclaimedBytes: integer })),
  "room/list": method(run.extend({ afterSeq: integer.optional() }), RoomMessageSchema.array()),
  "room/cancelReplies": method(run, ok),
  "room/post": method(run.extend({ content: id, target: id.optional(), clarify: flag.optional(),
    steeringMode: z.enum(["replan_now", "defer_next_iteration"]).optional() }), RoomMessageSchema),
  "room/crystallizeConsensus": method(run.extend({ markdown: text.optional() }), z.object({ version: integer, path: text })),
  "agent/post": method(node.extend({ content: id }), ok.extend({ turnId: id })),
  "components/list": method(empty, z.object({ id, name: text, role: NodeRoleSchema.optional(), type: NodeTypeSchema.optional(),
    label: text.optional(), instructions: text.optional() }).array()),
  "components/save": method(node.extend({ name: id }), ok),
  "components/delete": method(z.object({ id }), ok),
  "workflow/editGraph": method(graphEdit, ok.extend({ nodeId: id.optional(), edgeId: id.optional() })),
  "workflow/start": method(run, ok.extend({ errors: text.array().optional() })),
  "workflow/pause": method(run, ok),
  "workflow/kill": method(run, ok.extend({ generation: integer })),
  "workflow/retryExecution": method(run.extend({ executionId: id }), ok.extend({ executionId: id.optional(), error: text.optional() })),
  "workflow/updateNodeModel": method(node.extend({ modelId: id.optional(), runtime: runtime.optional(), effort: text.optional() }), ok),
  "workflow/updateNodePosition": method(node.merge(position), ok),
  "workflow/updateNodePositions": method(run.extend({ positions: position.extend({ nodeId: id }).array().min(1) }), ok),
  "workflow/setBreakpoint": method(run.extend({ edgeId: id, enabled: flag }), ok),
  "workflow/setCondaEnv": method(node.extend({ env: text }), ok),
  "decisions/releaseBreakpoint": method(decision, z.object({ released: flag, executionId: id.optional() })),
  "decisions/resolveHumanGate": method(decision.extend({ action: gateAction, comment: text.optional() }), z.object({ resolved: flag, action: gateAction.optional() })),
  "decisions/respondApproval": method(decision.extend({ action: z.enum(["allow_once", "allow_session", "deny"]), reason: text.optional() }), z.object({ resolved: flag })),
} as const;

export type RpcMethod = keyof typeof rpcMethods;
export type RpcParams<M extends RpcMethod> = z.input<(typeof rpcMethods)[M]["params"]>;
export type RpcResult<M extends RpcMethod> = z.output<(typeof rpcMethods)[M]["result"]>;
type MethodsWithOptionalParams = { [M in RpcMethod]: {} extends RpcParams<M> ? M : never }[RpcMethod];
export interface RpcClient {
  <M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
  <M extends MethodsWithOptionalParams>(method: M): Promise<RpcResult<M>>;
}

export function isRpcMethod(value: unknown): value is RpcMethod {
  return typeof value === "string" && Object.hasOwn(rpcMethods, value);
}
