import { meetingRpcMethods } from "./meeting.js";
import { z } from "zod";
import { AgentRuntimeSchema, LocalAgentCliSchema, ModelDescriptorSchema, ProjectRowSchema } from "./types.js";
import { WorkspaceModeSchema, WorkspaceBoardItemSchema, WorkspaceInlineCommentSchema, WorkspaceDetailsSchema, WorkspaceEntrySchema, WorkspaceSchema, WorkspaceTeamSchema } from "./workspace.js";

const id = z.string().trim().min(1);
const text = z.string();
const integer = z.number().int().nonnegative();
const flag = z.boolean();
const empty = z.object({});
const refresh = z.object({ forceRefresh: flag.optional() });
const ok = z.object({ ok: flag });
const models = ModelDescriptorSchema.array();
const files = z.object({ path: text, additions: integer, deletions: integer, binary: flag, status: text }).array();
const diff = z.object({ fromSha: id, toSha: id, files, totalAdditions: integer, totalDeletions: integer,
  patch: text, truncated: flag, nextOffset: integer.optional() });
const mergePreview = z.object({ cleanWorktree: flag, dirtyFiles: text.array(), targetBranch: id,
  targetHeadSha: id, sourceSha: id, hasConflicts: flag, conflictFiles: text.array(), conflictDetail: text,
  affectedFiles: files, alreadyMerged: flag, canFastForward: flag });

function method<P extends z.ZodTypeAny, R extends z.ZodTypeAny>(params: P, result: R) {
  return { params, result };
}

const workspace = z.object({ workspaceId: id });
const workspaceTask = workspace.extend({ taskId: id });

export const rpcMethods = {
  ...meetingRpcMethods,
  "workspace/teamPresets": method(empty, z.array(z.object({ name: id, members: WorkspaceTeamSchema.innerType().shape.members, concurrency: integer }))),
  "workspace/savePreset": method(z.object({ name: id.max(100), team: WorkspaceTeamSchema }), ok),
  "workspace/repoProfile": method(z.object({ projectId: id }), z.object({ files: text.array(), recommendedCommand: text, branch: text.nullable() })),
  "workspace/team": method(z.object({ projectId: id }), WorkspaceTeamSchema),
  "workspace/saveTeam": method(z.object({ projectId: id, team: WorkspaceTeamSchema }), WorkspaceTeamSchema),
  "workspace/list": method(z.object({ projectId: id }), WorkspaceSchema.array()),
  "workspace/start": method(z.object({
    projectId: id, goal: id.max(16_000), mode: WorkspaceModeSchema.optional(), memberId: id.optional(), requireReview: flag.default(false), requestId: z.string().uuid(),
  }), WorkspaceDetailsSchema),
  "workspace/state": method(workspace, WorkspaceDetailsSchema),
  "workspace/liveOutput": method(workspaceTask.extend({ withSequence: flag.optional() }), z.object({ text, thinking: text, sequence: integer.optional() })),
  "workspace/history": method(workspaceTask.extend({ afterSeq: integer.optional() }), WorkspaceEntrySchema.array()),
  "workspace/send": method(workspaceTask.extend({
    content: id.max(16_000), requestId: id.max(120), inlineComment: WorkspaceInlineCommentSchema.optional(),
  }), WorkspaceEntrySchema),
  "workspace/stop": method(workspaceTask, ok),
  "workspace/resume": method(workspaceTask, ok),
  "workspace/exportBranch": method(workspace.extend({ expectedCandidateSha: id.optional(), branch: id }), z.object({ branch: id, sha: id })),
  "workspace/delete": method(workspace.extend({ confirmedStoppedTasks: z.array(id).optional() }), ok),
  "workspace/diff": method(workspace.extend({ offset: integer.optional(), taskId: id.optional(), expectedSha: id, filePath: text.optional(), summaryOnly: flag.optional() }), diff),
  "workspace/taskLiveDiff": method(workspaceTask.extend({ filePath: text.optional(), offset: integer.optional(), summaryOnly: flag.optional(), snapshotToken: text.max(160).optional() }), diff.extend({ snapshotToken: text.optional() })),
  "workspace/board": method(workspace.extend({ limit: integer.positive().max(1000).optional() }), WorkspaceBoardItemSchema.array()),
  "workspace/prepareCandidate": method(workspace, WorkspaceDetailsSchema),
  "workspace/previewMerge": method(workspace.extend({ expectedCandidateSha: id }), mergePreview),
  "workspace/merge": method(workspace.extend({ expectedCandidateSha: id, confirmation: z.object({ targetHeadSha: id, mode: z.enum(["ff", "three-way"]) }).optional() }), WorkspaceSchema),
  "system/models": method(z.object({ runtime: AgentRuntimeSchema }), models),
  "system/agentClis": method(refresh, z.object({ agents: LocalAgentCliSchema.array(), configPath: text, configError: text.optional() })),
  "system/doctor": method(empty, z.object({ nodeVersion: text, nodePath: text, gitVersion: text.nullable(),
    gitMergeTree: flag, agents: LocalAgentCliSchema.array(), configError: text.optional() })),
  "system/capabilities": method(refresh, z.object({ codexModels: models, agyModels: models })),
  "projects/list": method(empty, ProjectRowSchema.array()),
  "projects/upsert": method(z.object({ name: id, repoPath: id }), ProjectRowSchema),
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
