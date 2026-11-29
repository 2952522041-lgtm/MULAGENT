import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { agentRuntimeForNode, MAX_WORKFLOW_ITERATIONS, type PermissionPolicy, type RunStatus, type WorkflowGraphSpec } from "@simflow/protocol";
import type { EarlyStopAckRecord, EarlyStopPauseRecord, ProjectRow, WorkflowRunRow } from "../types.js";

export class ProjectsRunsRepository {
  constructor(private readonly db: Database.Database) {}

  upsertProject(input: {
    id?: string;
    name: string;
    repoPath: string;
    condaEnv?: string | null;
    defaultSimConfig?: string | null;
    permissionPolicy?: PermissionPolicy | null;
  }): ProjectRow {
    const existing = this.db
      .prepare("SELECT * FROM projects WHERE repo_path = ?")
      .get(input.repoPath) as ProjectRow | undefined;
    if (existing) {
      const nextPolicy =
        input.permissionPolicy !== undefined ? input.permissionPolicy : existing.permission_policy;
      this.db
        .prepare("UPDATE projects SET name = ?, conda_env = ?, default_sim_config = ?, permission_policy = ? WHERE id = ?")
        .run(
          input.name,
          input.condaEnv ?? existing.conda_env,
          input.defaultSimConfig ?? existing.default_sim_config,
          nextPolicy ?? null,
          existing.id,
        );
      return this.getProject(existing.id)!;
    }
    const id = input.id ?? `proj_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO projects(id, name, repo_path, conda_env, default_sim_config, permission_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.name,
        input.repoPath,
        input.condaEnv ?? null,
        input.defaultSimConfig ?? null,
        input.permissionPolicy ?? null,
        now,
      );
    return this.getProject(id)!;
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  }

  listProjects(): ProjectRow[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY created_at DESC").all() as ProjectRow[];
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
    const id = input.id ?? `run_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO workflow_runs(
            id, project_id, title, status, worktree_path, branch_name, base_sha, permission_policy, workflow_json,
            current_iteration, max_iterations, generation, consensus_version, created_at, updated_at
          ) VALUES (?, ?, ?, 'aligning', ?, ?, ?, ?, ?, 0, ?, 1, 0, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.title,
          input.worktreePath,
          input.branchName,
          input.baseSha ?? null,
          input.permissionPolicy ?? null,
          JSON.stringify(input.workflow),
          Math.min(input.maxIterations ?? MAX_WORKFLOW_ITERATIONS, MAX_WORKFLOW_ITERATIONS),
          now,
          now,
        );
      this.registerGraphAgents(id, input.workflow);
    });
    tx();
    return this.getRun(id)!;
  }

  getRun(id: string): WorkflowRunRow | undefined {
    return this.db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as WorkflowRunRow | undefined;
  }

  listRuns(projectId?: string): WorkflowRunRow[] {
    if (projectId) {
      return this.db
        .prepare("SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY updated_at DESC")
        .all(projectId) as WorkflowRunRow[];
    }
    return this.db.prepare("SELECT * FROM workflow_runs ORDER BY updated_at DESC").all() as WorkflowRunRow[];
  }

  updateRunStatus(runId: string, status: RunStatus): void {
    const now = Date.now();
    if (status === "awaiting_merge" || status === "completed" || status === "exhausted") {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE run_id = ?")
        .get(runId) as { max_seq: number } | undefined;
      this.db
        .prepare("UPDATE workflow_runs SET status = ?, last_terminal_room_seq = ?, updated_at = ? WHERE id = ?")
        .run(status, maxRow?.max_seq ?? 0, now, runId);
      return;
    }
    this.db.prepare("UPDATE workflow_runs SET status = ?, updated_at = ? WHERE id = ?").run(status, now, runId);
  }

  updateRunPermissionPolicy(runId: string, policy: PermissionPolicy | null): void {
    this.db
      .prepare("UPDATE workflow_runs SET permission_policy = ?, updated_at = ? WHERE id = ?")
      .run(policy, Date.now(), runId);
  }

  deleteRunRecords(runId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM join_slots WHERE run_id = ?").run(runId);
      this.db
        .prepare("DELETE FROM worktree_leases WHERE owner_execution_id IN (SELECT id FROM node_executions WHERE run_id = ?)")
        .run(runId);
      this.db
        .prepare("DELETE FROM pending_decisions WHERE execution_id IN (SELECT id FROM node_executions WHERE run_id = ?)")
        .run(runId);
      this.db.prepare("DELETE FROM run_events WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM sim_iterations WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM agent_turns WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM room_messages WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM node_executions WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM node_sessions WHERE run_id = ?").run(runId);
      this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(runId);
    });
    tx();
  }

  updateRunIteration(
    runId: string,
    iteration: number,
    bestIteration?: number | null,
    bestSimIterationId?: string | null,
  ): void {
    const now = Date.now();
    if (bestIteration !== undefined) {
      const resolvedBestSimId =
        bestSimIterationId !== undefined ? bestSimIterationId : bestIteration === null ? null : undefined;
      if (resolvedBestSimId !== undefined) {
        this.db
          .prepare(
            "UPDATE workflow_runs SET current_iteration = ?, best_iteration = ?, best_sim_iteration_id = ?, updated_at = ? WHERE id = ?",
          )
          .run(iteration, bestIteration, resolvedBestSimId, now, runId);
      } else {
        this.db
          .prepare("UPDATE workflow_runs SET current_iteration = ?, best_iteration = ?, updated_at = ? WHERE id = ?")
          .run(iteration, bestIteration, now, runId);
      }
    } else if (bestSimIterationId !== undefined) {
      this.db
        .prepare("UPDATE workflow_runs SET current_iteration = ?, best_sim_iteration_id = ?, updated_at = ? WHERE id = ?")
        .run(iteration, bestSimIterationId, now, runId);
    } else {
      this.db
        .prepare("UPDATE workflow_runs SET current_iteration = ?, updated_at = ? WHERE id = ?")
        .run(iteration, now, runId);
    }
  }

  setEarlyStopPause(runId: string, pause: EarlyStopPauseRecord | null): void {
    this.db
      .prepare("UPDATE workflow_runs SET early_stop_pause_json = ?, updated_at = ? WHERE id = ?")
      .run(pause ? JSON.stringify(pause) : null, Date.now(), runId);
  }

  setEarlyStopAck(runId: string, ack: EarlyStopAckRecord | null): void {
    this.db
      .prepare("UPDATE workflow_runs SET early_stop_ack_json = ?, updated_at = ? WHERE id = ?")
      .run(ack ? JSON.stringify(ack) : null, Date.now(), runId);
  }

  advanceRunIteration(runId: string, generation: number, nextIteration: number): void {
    this.db
      .prepare(`
        UPDATE workflow_runs SET current_iteration = ?, deferred_room_seq_ceiling = NULL, updated_at = ?
        WHERE id = ? AND generation = ? AND current_iteration < ?
      `)
      .run(nextIteration, Date.now(), runId, generation, nextIteration);
  }

  updateRunWorkflow(runId: string, workflow: WorkflowGraphSpec): void {
    this.db
      .prepare("UPDATE workflow_runs SET workflow_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(workflow), Date.now(), runId);
  }

  registerGraphAgents(runId: string, graph: WorkflowGraphSpec): void {
    const add = this.db.prepare(`INSERT OR IGNORE INTO node_sessions
      (run_id, node_id, runtime, model_id, reasoning_effort, last_synced_room_seq) VALUES (?, ?, ?, ?, ?, 0)`);
    for (const node of graph.nodes) {
      const runtime = agentRuntimeForNode(node);
      if (runtime) add.run(runId, node.id, runtime, node.config.model ?? "", node.config.reasoningEffort ?? null);
    }
  }

  bumpConsensusVersion(runId: string, consensusMdPath: string): number {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE workflow_runs
           SET consensus_version = consensus_version + 1,
               consensus_md_path = ?,
               deferred_room_seq_ceiling = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(consensusMdPath, Date.now(), runId);
      const row = this.db.prepare("SELECT consensus_version FROM workflow_runs WHERE id = ?").get(runId) as {
        consensus_version: number;
      };
      return row.consensus_version;
    });
    return tx();
  }

  bumpRunGeneration(runId: string, nextStatus: RunStatus = "paused"): number {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE workflow_runs
           SET generation = generation + 1,
               status = ?,
               deferred_room_seq_ceiling = NULL,
               early_stop_pause_json = NULL,
               early_stop_ack_json = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextStatus, Date.now(), runId);
      this.db
        .prepare("UPDATE node_executions SET state = 'cancelled' WHERE run_id = ? AND state IN ('ready', 'running', 'waiting')")
        .run(runId);
      this.db
        .prepare(`
          UPDATE agent_turns SET status = 'interrupted', finished_at = ?
          WHERE run_id = ? AND status IN ('prepared', 'running')
            AND COALESCE(prompt_ref, '') NOT IN ('advisor/private', 'advisor/room', 'watchdog/private', 'watchdog/room')
        `)
        .run(Date.now(), runId);
      this.db
        .prepare(`
          UPDATE pending_decisions SET state = 'expired' WHERE state IN ('pending', 'decided')
          AND execution_id IN (SELECT id FROM node_executions WHERE run_id = ?)
        `)
        .run(runId);
      const row = this.db.prepare("SELECT generation FROM workflow_runs WHERE id = ?").get(runId) as {
        generation: number;
      };
      return row.generation;
    });
    return tx();
  }

  recoverInterruptedRuns(): void {
    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE workflow_runs SET status = 'failed', updated_at = ?
          WHERE status IN ('aligning', 'running', 'paused') AND EXISTS (
            SELECT 1 FROM node_executions ne WHERE ne.run_id = workflow_runs.id
            AND ne.generation = workflow_runs.generation
            AND (
              ne.state = 'running'
              OR (
                ne.state = 'waiting'
                AND NOT EXISTS (
                  SELECT 1 FROM pending_decisions pd
                  WHERE pd.execution_id = ne.id AND pd.kind = 'human_gate' AND pd.state = 'pending'
                )
              )
            )
          )
        `)
        .run(Date.now());
      this.db.prepare("UPDATE workflow_runs SET status = 'paused' WHERE status = 'running'").run();
      this.db
        .prepare(`
          UPDATE node_executions SET state = 'interrupted'
          WHERE state = 'running'
             OR (
               state = 'waiting'
               AND NOT EXISTS (
                 SELECT 1 FROM pending_decisions pd
                 WHERE pd.execution_id = node_executions.id AND pd.kind = 'human_gate' AND pd.state = 'pending'
               )
             )
        `)
        .run();
      this.db
        .prepare(`UPDATE pending_decisions SET state = 'expired' WHERE kind = 'approval' AND state IN ('pending', 'decided')`)
        .run();
      this.db
        .prepare(`UPDATE agent_turns SET status = 'interrupted', finished_at = ? WHERE status IN ('prepared', 'running')`)
        .run(Date.now());
      this.db
        .prepare(`UPDATE worktree_leases SET owner_execution_id = NULL, expires_at = NULL WHERE owner_execution_id IS NOT NULL`)
        .run();
    })();
  }
}
