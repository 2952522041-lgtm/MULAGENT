import { z } from "zod";
import { AgentRuntimeSchema } from "./models.js";

const id = z.string().trim().min(1).max(120);
const description = z.string().trim().min(1).max(16_000);
export const WorkspaceRoleSchema = z.enum(["lead", "developer", "architect", "designer", "reviewer"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const WorkspaceMemberSchema = z.object({
  id,
  name: id,
  role: WorkspaceRoleSchema,
  runtime: AgentRuntimeSchema,
  model: z.string().trim().max(200).default(""),
  effort: z.string().trim().max(60).default(""),
  capability: z.enum(["read", "write"]),
  when: description,
  instructions: description,
});
export type WorkspaceMember = z.infer<typeof WorkspaceMemberSchema>;

export const WorkspaceEvalConfigSchema = z.object({
  command: description, metric: id, direction: z.enum(["minimize", "maximize"]),
});
export const WorkspaceTeamSchema = z.object({
  members: WorkspaceMemberSchema.array().min(1).max(24),
  evaluation: WorkspaceEvalConfigSchema.optional(),
  securityMode: z.enum(["auto", "strict"]).optional(),
  sharedInstructions: z.string().trim().max(16000).optional(),
  concurrency: z.number().int().min(1).max(16),
  validationCommand: z.string().trim().max(4000).default(""),
  validationTimeoutSeconds: z.number().int().min(1).max(86_400).default(600),
  reminderSeconds: z.number().int().min(1).max(86_400).default(600),
  taskBudgetSeconds: z.number().int().min(1).max(86_400).nullable().default(null),
}).superRefine(({ members, securityMode }, ctx) => {
  if (members.filter(member => member.role === "lead").length !== 1) {
    ctx.addIssue({ code: "custom", message: "团队必须有且仅有一名 Lead", path: ["members"] });
  }
  if (new Set(members.map(member => member.id)).size !== members.length) {
    ctx.addIssue({ code: "custom", message: "成员 ID 必须唯一", path: ["members"] });
  }
  for (const [index, member] of members.entries()) {
    if (!["lead", "developer"].includes(member.role) && member.capability !== "read") {
      ctx.addIssue({ code: "custom", message: "专家角色必须使用只读能力", path: ["members", index, "capability"] });
    }
    if (securityMode === "strict" && member.capability === "write" && !["codex", "agy"].includes(member.runtime)) {
      ctx.addIssue({ code: "custom", message: "严格模式的写成员需要支持交互审批的 Codex 或 AGY", path: ["members", index, "runtime"] });
    }
    const supported = member.role === "lead" ? ["codex", "agy"] : ["codex", "agy", "cli:claude", "cli:gemini"];
    if (member.capability === "read" && !supported.includes(member.runtime)) {
      ctx.addIssue({ code: "custom", message: "此 CLI 没有可用的只读隔离模式", path: ["members", index, "runtime"] });
    }
  }
});
export type WorkspaceTeam = z.infer<typeof WorkspaceTeamSchema>;

export const WorkspaceTaskBriefSchema = z.object({
  title: id,
  deliverable: description,
  scope: z.array(z.string().trim().min(1).max(500)).max(64),
  interfaces: description,
  dependencies: id.array().max(128).default([]),
  acceptance: description,
});
export type WorkspaceTaskBrief = z.infer<typeof WorkspaceTaskBriefSchema>;

export const WorkspaceReportSchema = z.object({
  summary: description,
  verification: z.string().trim().max(16_000).default(""),
  artifacts: z.string().trim().max(4000).default(""),
  remaining: z.string().trim().max(4000).default(""),
  verdict: z.enum(["approve", "reject"]).optional(),
});
export type WorkspaceReport = z.infer<typeof WorkspaceReportSchema>;

export const WorkspaceActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("dispatch"), key: id, memberId: id, task: WorkspaceTaskBriefSchema }),
  z.object({ action: z.literal("message"), key: id, taskId: id, content: description }),
  z.object({ action: z.literal("cancel_task"), taskId: id }),
  z.object({ action: z.literal("wait") }),
  z.object({ action: z.literal("ask"), question: description }),
  z.object({ action: z.literal("report"), report: WorkspaceReportSchema }),
  z.object({ action: z.literal("run_eval") }),
  z.object({ action: z.literal("integrate"), reviewerId: id.optional() }),
  z.object({ action: z.literal("finish"), summary: description }),
]);
export type WorkspaceAction = z.infer<typeof WorkspaceActionSchema>;

export const WorkspaceStatusSchema = z.enum(["active", "ready", "finished", "failed", "interrupted", "cancelled", "merged"]);
export const WorkspaceTaskStatusSchema = z.enum(["queued", "running", "waiting_tasks", "waiting_user", "validating", "succeeded", "failed", "interrupted", "stopping", "cancelled", "blocked"]);
export const WorkspaceCandidateSchema = z.object({
  sha: z.string(),
  leadSha: z.string(),
  workerCommits: z.record(z.string()).default({}),
  worktreePath: z.string().nullable(),
  validationCommand: z.string(),
  validation: z.enum(["pending", "passed", "failed", "skipped"]),
  validationLog: z.string().nullable(),
  validationSummary: z.string().nullable(),
  reviewTaskId: id.nullable(),
  reviewRequired: z.boolean(),
  error: z.string().nullable(),
});
export const WorkspaceEvalSchema = z.object({
  id: z.string().uuid(), workspaceId: id, sha: id, config: WorkspaceEvalConfigSchema, startedAt: z.number(), endedAt: z.number().nullable(),
  status: z.enum(["running", "completed", "failed", "interrupted"]), metrics: z.record(z.string(), z.number().finite()),
  candidate: WorkspaceCandidateSchema.optional(), videos: z.array(z.string()).optional(), condaEnv: z.string().optional(),
  images: z.array(z.string()), error: z.string().nullable(),
});
export type WorkspaceEval = z.infer<typeof WorkspaceEvalSchema>;

export const WorkspaceSchema = z.object({
  id, projectId: id, goal: description, status: WorkspaceStatusSchema, leadTaskId: id,
  worktreePath: z.string().nullable(), baseSha: z.string().nullable(), targetBranch: z.string().nullable(),
  requireReview: z.boolean(), initialRequireReview: z.boolean().optional(), candidate: WorkspaceCandidateSchema.nullable(), summary: z.string().nullable(),
  securityMode: z.enum(["auto", "strict"]).optional(),
  deletionRequested: z.boolean().optional(),
  mergeSha: z.string().nullable(), createdAt: z.number(), updatedAt: z.number(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;
export type WorkspaceCandidate = z.infer<typeof WorkspaceCandidateSchema>;
export const WorkspaceTaskSchema = z.object({
  id, workspaceId: id, parentId: id.nullable(), dispatchKey: z.string(),
  withdrawn: z.boolean().optional(),
  member: WorkspaceMemberSchema, brief: WorkspaceTaskBriefSchema, status: WorkspaceTaskStatusSchema,
  effectiveModel: z.string().nullable().default(null), effectiveEffort: z.string().nullable().default(null),
  sessionId: z.string().nullable(), turnId: z.string().nullable(), worktreePath: z.string().nullable(),
  inputSha: z.string().nullable(), commitSha: z.string().nullable(), reviewOf: z.string().nullable(),
  report: WorkspaceReportSchema.nullable(), reason: z.string().nullable(),
  createdAt: z.number(), startedAt: z.number().nullable(), finishedAt: z.number().nullable(),
  lastActivityAt: z.number().nullable(), activeSince: z.number().nullable().default(null), activeMs: z.number().int().nonnegative(), reminded: z.boolean(),
});
export type WorkspaceTask = z.infer<typeof WorkspaceTaskSchema>;

export const WorkspaceEntrySchema = z.object({
  seq: z.number(), taskId: id, time: z.number(),
  kind: z.enum(["system", "agent", "thinking", "user", "lead", "output", "dispatch", "report", "question", "validation"]),
  tool: z.object({ id: z.string(), phase: z.enum(["start", "end"]), ok: z.boolean().optional() }).optional(),
  text: z.string(), relatedTaskId: id.nullable(), requestId: z.string().nullable(),
  delivery: z.enum(["queued", "sending", "delivered", "failed"]).nullable(),
  error: z.string().nullable(),
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceApprovalSchema = z.object({ id, taskId: id, kind: z.string(), detail: z.string(), canRemember: z.boolean().optional() });
export type WorkspaceApproval = z.infer<typeof WorkspaceApprovalSchema>;
export const WorkspaceDetailsSchema = z.object({ workspace: WorkspaceSchema, tasks: WorkspaceTaskSchema.array(), hasEvaluations: z.boolean().optional(), approvals: WorkspaceApprovalSchema.array().optional() });
export type WorkspaceDetails = z.infer<typeof WorkspaceDetailsSchema>;

export const MeetingMessageSchema = z.object({
  seq: z.number(), kind: z.enum(["user", "agent", "error", "handoff"]), author: z.string(),
  text: z.string(), time: z.number(), workspaceId: z.string().optional(),
});
export type MeetingMessage = z.infer<typeof MeetingMessageSchema>;
