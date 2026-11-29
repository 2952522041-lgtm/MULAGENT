import { z } from "zod";
import { PermissionPolicySchema, RoomMessageKindSchema } from "./types.js";

export const ProjectRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  repo_path: z.string(),
  conda_env: z.string().nullable(),
  default_sim_config: z.string().nullable(),
  permission_policy: PermissionPolicySchema.nullable(),
  created_at: z.number(),
});
export type ProjectRow = z.infer<typeof ProjectRowSchema>;

export const WorkflowRunRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  title: z.string(),
  status: z.enum(["aligning", "running", "paused", "awaiting_merge", "completed", "exhausted", "failed", "cancelled"]),
  worktree_path: z.string(),
  branch_name: z.string(),
  base_sha: z.string().nullable(),
  workflow_json: z.string(),
  current_iteration: z.number(),
  max_iterations: z.number(),
  best_iteration: z.number().nullable(),
  best_sim_iteration_id: z.string().nullable(),
  generation: z.number(),
  consensus_version: z.number(),
  consensus_md_path: z.string().nullable(),
  deferred_room_seq_ceiling: z.number().nullable(),
  last_terminal_room_seq: z.number().nullable(),
  permission_policy: PermissionPolicySchema.nullable(),
  early_stop_pause_json: z.string().nullable(),
  early_stop_ack_json: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type WorkflowRunRow = z.infer<typeof WorkflowRunRowSchema>;

export const NodeExecutionRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  activation_key: z.string(),
  node_id: z.string(),
  iteration: z.number(),
  review_attempt: z.number(),
  generation: z.number(),
  state: z.enum(["ready", "running", "waiting", "done", "failed", "cancelled", "interrupted"]),
  input_json: z.string(),
  result_json: z.string().nullable(),
});
export type NodeExecutionRow = z.infer<typeof NodeExecutionRowSchema>;

export const PendingDecisionRowSchema = z.object({
  id: z.string(),
  execution_id: z.string(),
  kind: z.enum(["breakpoint", "approval", "human_gate"]),
  request_key: z.string(),
  payload_json: z.string(),
  state: z.enum(["pending", "decided", "delivered", "expired"]),
  decision_json: z.string().nullable(),
});
export type PendingDecisionRow = z.infer<typeof PendingDecisionRowSchema>;

export const SimIterationRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  execution_id: z.string().nullable(),
  generation: z.number(),
  iteration: z.number(),
  attempt: z.number(),
  commit_sha: z.string(),
  manifest_json: z.string(),
  runner_status: z.string(),
  report_status: z.string(),
  passed: z.number().nullable(),
  exploded: z.number().nullable(),
  primary_metric_name: z.string().nullable(),
  primary_metric_value: z.number().nullable(),
  metrics_json: z.string().nullable(),
  video_path: z.string().nullable(),
  plots_json: z.string().nullable(),
  keyframes_json: z.string().nullable(),
  diagnostics: z.string().nullable(),
  created_at: z.number(),
});
export type SimIterationRow = z.infer<typeof SimIterationRowSchema>;

export const AgentTurnRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  node_id: z.string(),
  execution_id: z.string().nullable(),
  generation: z.number(),
  iteration: z.number(),
  external_turn_id: z.string().nullable(),
  room_seq_from: z.number().nullable(),
  room_seq_to: z.number().nullable(),
  consensus_version: z.number().nullable(),
  prompt_ref: z.string().nullable(),
  prompt_summary: z.string().nullable(),
  reasoning_summary: z.string().nullable(),
  response_text: z.string().nullable(),
  tool_calls_json: z.string().nullable(),
  diff_patch: z.string().nullable(),
  commit_sha: z.string().nullable(),
  status: z.string(),
  started_at: z.number(),
  finished_at: z.number().nullable(),
});
export type AgentTurnRow = z.infer<typeof AgentTurnRowSchema>;

export const RoomMessageSchema = z.object({
  id: z.string(), runId: z.string(), seq: z.number(), sender: z.string(), target: z.string(),
  kind: RoomMessageKindSchema, content: z.string(), attachments: z.array(z.string()), createdAt: z.number(),
});
export const RunEventSchema = z.object({
  runId: z.string(), seq: z.number(), kind: z.string(), payload: z.record(z.unknown()),
});
