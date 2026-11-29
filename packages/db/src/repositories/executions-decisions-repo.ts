import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { HandoffEnvelope, NodeExecutionState } from "@simflow/protocol";
import type { JoinSlotRow, NodeExecutionRow, PendingDecisionRow, WorkflowRunRow } from "../types.js";

export class ExecutionsDecisionsRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly getRun: (id: string) => WorkflowRunRow | undefined,
  ) {}

  enqueueNodeExecution(input: {
    runId: string;
    activationKey: string;
    nodeId: string;
    iteration: number;
    reviewAttempt?: number;
    generation: number;
    inputPayload: unknown;
  }): { created: boolean; execution: NodeExecutionRow } {
    const id = `exec_${randomUUID().slice(0, 10)}`;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM node_executions WHERE run_id = ? AND activation_key = ?")
        .get(input.runId, input.activationKey) as NodeExecutionRow | undefined;
      if (existing) return { created: false, execution: existing };
      this.db
        .prepare(
          `INSERT INTO node_executions(
            id, run_id, activation_key, node_id, iteration, review_attempt, generation, state, input_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
        )
        .run(
          id,
          input.runId,
          input.activationKey,
          input.nodeId,
          input.iteration,
          input.reviewAttempt ?? 0,
          input.generation,
          JSON.stringify(input.inputPayload),
        );
      const createdRow = this.db.prepare("SELECT * FROM node_executions WHERE id = ?").get(id) as NodeExecutionRow;
      return { created: true, execution: createdRow };
    });
    return tx();
  }

  claimNextReadyExecution(
    runId: string,
    opts: {
      maxConcurrent?: number;
      isWritable?: (nodeId: string) => boolean;
      disallowSameNodeConcurrent?: boolean;
    } = {},
  ): NodeExecutionRow | undefined {
    const tx = this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run || !["running", "aligning", "paused"].includes(run.status)) return undefined;

      const maxConcurrent = Math.max(1, opts.maxConcurrent ?? 1);
      const runningRows = this.db
        .prepare("SELECT * FROM node_executions WHERE run_id = ? AND generation = ? AND state = 'running'")
        .all(runId, run.generation) as NodeExecutionRow[];

      if (runningRows.length >= maxConcurrent) return undefined;

      const isWritable = opts.isWritable ?? (() => false);
      const hasActiveWriter = runningRows.some((r) => isWritable(r.node_id));
      const runningNodeIds = new Set(runningRows.map((r) => r.node_id));

      const readyRows = this.db
        .prepare(
          `SELECT * FROM node_executions
           WHERE run_id = ? AND generation = ? AND state = 'ready'
             AND (? = 'running' OR json_extract(input_json, '$.metadata.privateMessage') = 1)
           ORDER BY rowid ASC`,
        )
        .all(runId, run.generation, run.status) as NodeExecutionRow[];

      for (const candidate of readyRows) {
        if (isWritable(candidate.node_id) && hasActiveWriter) continue;
        if (opts.disallowSameNodeConcurrent !== false && runningNodeIds.has(candidate.node_id)) continue;
        const updated = this.db
          .prepare("UPDATE node_executions SET state = 'running' WHERE id = ? AND state = 'ready'")
          .run(candidate.id);
        if (updated.changes > 0) {
          return { ...candidate, state: "running" as const };
        }
      }
      return undefined;
    });
    return tx();
  }

  retryNodeExecution(runId: string, executionId: string): NodeExecutionRow | undefined {
    const tx = this.db.transaction(() => {
      const run = this.getRun(runId);
      if (!run || run.status === "exhausted") return undefined;
      const exec = this.getExecution(executionId);
      if (!exec || exec.run_id !== runId || exec.generation !== run.generation) return undefined;
      if (exec.state !== "failed" && exec.state !== "interrupted") return undefined;
      const priorSigs: string[] = [];
      if (exec.result_json) {
        try {
          const prev = JSON.parse(exec.result_json) as { errorSignature?: unknown; priorErrorSignatures?: unknown };
          if (Array.isArray(prev.priorErrorSignatures)) {
            for (const s of prev.priorErrorSignatures) if (typeof s === "string") priorSigs.push(s);
          }
          if (typeof prev.errorSignature === "string" && prev.errorSignature) {
            priorSigs.push(prev.errorSignature);
          }
        } catch {
          // ignore
        }
      }
      const nextResult = priorSigs.length > 0 ? JSON.stringify({ priorErrorSignatures: priorSigs.slice(-5) }) : null;
      this.db.prepare("UPDATE node_executions SET state = 'ready', result_json = ? WHERE id = ?").run(nextResult, exec.id);
      this.db.prepare("UPDATE workflow_runs SET status = 'running', updated_at = ? WHERE id = ?").run(Date.now(), runId);
      return this.getExecution(exec.id);
    });
    return tx();
  }

  listRecentFailedErrorSignatures(runId: string, generation: number, limit = 5, currentExecutionId?: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id, result_json FROM node_executions
         WHERE run_id = ? AND generation = ?
           AND (state = 'failed' OR id = ?)
           AND COALESCE(json_extract(input_json, '$.metadata.privateMessage'), 0) != 1
         ORDER BY rowid DESC LIMIT ?`,
      )
      .all(runId, generation, currentExecutionId ?? "", limit) as Array<{ id: string; result_json: string | null }>;
    const signatures: string[] = [];
    for (const row of rows.reverse()) {
      if (!row.result_json) continue;
      try {
        const parsed = JSON.parse(row.result_json) as { errorSignature?: unknown; priorErrorSignatures?: unknown };
        if (Array.isArray(parsed.priorErrorSignatures)) {
          for (const s of parsed.priorErrorSignatures) if (typeof s === "string" && s) signatures.push(s);
        }
        if (typeof parsed.errorSignature === "string" && parsed.errorSignature) {
          signatures.push(parsed.errorSignature);
        }
      } catch {
        // ignore
      }
    }
    return signatures.slice(-limit);
  }

  pendingJoinSlots(runId: string, generation: number): JoinSlotRow[] {
    return this.db.prepare(`
      SELECT j.* FROM join_slots AS j WHERE j.run_id = ? AND j.join_key GLOB ?
        AND NOT EXISTS (SELECT 1 FROM node_executions AS e WHERE e.run_id = j.run_id AND e.activation_key = j.join_key)
      ORDER BY j.arrived_at, j.source_edge_id
    `).all(runId, `gen:${generation}:*`) as JoinSlotRow[];
  }

  recordJoinArrival(input: {
    runId: string;
    joinKey: string;
    sourceEdgeId: string;
    sourceExecutionId: string;
    envelope: HandoffEnvelope;
  }): { arrivedCount: number; slots: Array<{ sourceEdgeId: string; sourceExecutionId: string; envelope: HandoffEnvelope }> } {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO join_slots(run_id, join_key, source_edge_id, source_execution_id, envelope_json, arrived_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.runId,
          input.joinKey,
          input.sourceEdgeId,
          input.sourceExecutionId,
          JSON.stringify(input.envelope),
          Date.now(),
        );
      const rows = this.db
        .prepare("SELECT * FROM join_slots WHERE run_id = ? AND join_key = ? ORDER BY arrived_at ASC, source_edge_id ASC")
        .all(input.runId, input.joinKey) as JoinSlotRow[];
      const slots = rows.map((row) => ({
        sourceEdgeId: row.source_edge_id,
        sourceExecutionId: row.source_execution_id,
        envelope: JSON.parse(row.envelope_json) as HandoffEnvelope,
      }));
      return { arrivedCount: slots.length, slots };
    });
    return tx();
  }

  getExecution(executionId: string): NodeExecutionRow | undefined {
    return this.db.prepare("SELECT * FROM node_executions WHERE id = ?").get(executionId) as NodeExecutionRow | undefined;
  }

  listExecutions(runId: string): NodeExecutionRow[] {
    return this.db.prepare("SELECT * FROM node_executions WHERE run_id = ? ORDER BY rowid ASC").all(runId) as NodeExecutionRow[];
  }

  updateExecutionState(
    executionId: string,
    expectedGeneration: number,
    state: NodeExecutionState,
    result?: unknown,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE node_executions
         SET state = ?, result_json = COALESCE(?, result_json)
         WHERE id = ? AND generation = ?
           AND EXISTS (SELECT 1 FROM workflow_runs r WHERE r.id = node_executions.run_id AND r.generation = ?)`,
      )
      .run(
        state,
        result !== undefined ? JSON.stringify(result) : null,
        executionId,
        expectedGeneration,
        expectedGeneration,
      );
    return res.changes > 0;
  }

  createPendingDecision(input: {
    executionId: string;
    kind: "breakpoint" | "approval" | "human_gate";
    requestKey: string;
    payload: unknown;
  }): { created: boolean; decision: PendingDecisionRow } {
    const id = `dec_${randomUUID().slice(0, 10)}`;
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM pending_decisions WHERE execution_id = ? AND request_key = ?")
        .get(input.executionId, input.requestKey) as PendingDecisionRow | undefined;
      if (existing) return { created: false, decision: existing };
      this.db
        .prepare(
          `INSERT INTO pending_decisions(id, execution_id, kind, request_key, payload_json, state)
           VALUES (?, ?, ?, ?, ?, 'pending')`,
        )
        .run(id, input.executionId, input.kind, input.requestKey, JSON.stringify(input.payload));
      const row = this.db.prepare("SELECT * FROM pending_decisions WHERE id = ?").get(id) as PendingDecisionRow;
      return { created: true, decision: row };
    });
    return tx();
  }

  resolvePendingDecision(
    decisionId: string,
    decisionPayload: unknown,
  ): { won: boolean; decision?: PendingDecisionRow } {
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare(`UPDATE pending_decisions SET state = 'decided', decision_json = ? WHERE id = ? AND state = 'pending'`)
        .run(JSON.stringify(decisionPayload), decisionId);
      if (res.changes === 0) {
        const existing = this.db
          .prepare("SELECT * FROM pending_decisions WHERE id = ?")
          .get(decisionId) as PendingDecisionRow | undefined;
        return { won: false, decision: existing };
      }
      const updated = this.db.prepare("SELECT * FROM pending_decisions WHERE id = ?").get(decisionId) as PendingDecisionRow;
      return { won: true, decision: updated };
    });
    return tx();
  }

  markDecisionDelivered(decisionId: string): void {
    this.db.prepare("UPDATE pending_decisions SET state = 'delivered' WHERE id = ? AND state = 'decided'").run(decisionId);
  }

  getDecision(decisionId: string): PendingDecisionRow | undefined {
    return this.db.prepare("SELECT * FROM pending_decisions WHERE id = ?").get(decisionId) as PendingDecisionRow | undefined;
  }

  expireDecision(decisionId: string): void {
    this.db
      .prepare("UPDATE pending_decisions SET state = 'expired' WHERE id = ? AND state IN ('pending', 'decided')")
      .run(decisionId);
  }

  expireApprovalsByEpochPrefix(prefix: string): number {
    const res = this.db
      .prepare("UPDATE pending_decisions SET state = 'expired' WHERE kind = 'approval' AND state = 'pending' AND request_key LIKE ?")
      .run(`${prefix}%`);
    return res.changes;
  }

  listPendingDecisions(runId?: string): PendingDecisionRow[] {
    if (runId) {
      return this.db
        .prepare(
          `SELECT pd.* FROM pending_decisions pd
           JOIN node_executions ne ON ne.id = pd.execution_id
           WHERE ne.run_id = ? AND pd.state = 'pending'`,
        )
        .all(runId) as PendingDecisionRow[];
    }
    return this.db.prepare("SELECT * FROM pending_decisions WHERE state = 'pending'").all() as PendingDecisionRow[];
  }
}
