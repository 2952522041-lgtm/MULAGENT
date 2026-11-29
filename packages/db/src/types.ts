import type { ProjectRow, WorkflowRunRow } from "@simflow/protocol";
export type { ProjectRow, WorkflowRunRow, NodeExecutionRow, PendingDecisionRow, SimIterationRow, AgentTurnRow } from "@simflow/protocol";
import type { AgentRuntime, MetricDirection, PermissionPolicy } from "@simflow/protocol";

export interface EarlyStopPauseRecord {
  generation: number;
  gateExecutionId: string;
  gateNodeId: string;
  iteration: number;
  primaryMetric: string;
  direction: MetricDirection;
  lastSimIterationId: string | null;
  sampleCountAtPause: number;
  reason: string;
}

export interface EarlyStopAckRecord {
  generation: number;
  acknowledgedSampleCount: number;
  acknowledgedSimIterationId: string | null;
}

export function resolveEffectivePermissionPolicy(
  run: Pick<WorkflowRunRow, "permission_policy"> | null | undefined,
  project?: Pick<ProjectRow, "permission_policy"> | null,
): PermissionPolicy {
  if (run?.permission_policy === "role_read_only" || run?.permission_policy === "full_access") {
    return run.permission_policy;
  }
  if (project?.permission_policy === "role_read_only") {
    return "role_read_only";
  }
  return "full_access";
}

export interface JoinSlotRow {
  run_id: string;
  join_key: string;
  source_edge_id: string;
  source_execution_id: string;
  envelope_json: string;
  arrived_at: number;
}

export interface NodeSessionRow {
  run_id: string;
  node_id: string;
  runtime: AgentRuntime;
  model_id: string;
  reasoning_effort: string | null;
  external_session_id: string | null;
  last_synced_room_seq: number;
}

export interface WorktreeLeaseRow {
  worktree_path: string;
  owner_execution_id: string | null;
  fencing_token: number;
  expires_at: number | null;
}
