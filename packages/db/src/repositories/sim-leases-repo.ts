import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { RunEventEnvelope } from "@simflow/protocol";
import type { SimIterationRow, WorktreeLeaseRow } from "../types.js";

export class SimLeasesRepository {
  constructor(private readonly db: Database.Database) {}

  acquireWorktreeLease(
    worktreePath: string,
    ownerExecutionId: string,
    ttlMs = 60_000,
    now = Date.now(),
  ): { acquired: boolean; fencingToken?: number; currentOwner?: string | null; expiredOwner?: string | null } {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM worktree_leases WHERE worktree_path = ?")
        .get(worktreePath) as WorktreeLeaseRow | undefined;

      if (!row) {
        this.db
          .prepare(
            "INSERT INTO worktree_leases(worktree_path, owner_execution_id, fencing_token, expires_at) VALUES (?, ?, 1, ?)",
          )
          .run(worktreePath, ownerExecutionId, now + ttlMs);
        return { acquired: true, fencingToken: 1 };
      }

      if (row.owner_execution_id === null) {
        const nextToken = row.fencing_token + 1;
        this.db
          .prepare("UPDATE worktree_leases SET owner_execution_id = ?, fencing_token = ?, expires_at = ? WHERE worktree_path = ?")
          .run(ownerExecutionId, nextToken, now + ttlMs, worktreePath);
        return { acquired: true, fencingToken: nextToken };
      }

      if (row.owner_execution_id === ownerExecutionId) {
        this.db
          .prepare("UPDATE worktree_leases SET expires_at = ? WHERE worktree_path = ?")
          .run(now + ttlMs, worktreePath);
        return { acquired: true, fencingToken: row.fencing_token };
      }

      if (row.expires_at !== null && row.expires_at <= now) {
        return { acquired: false, currentOwner: row.owner_execution_id, expiredOwner: row.owner_execution_id };
      }
      return { acquired: false, currentOwner: row.owner_execution_id };
    });
    return tx();
  }

  renewWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken: number, ttlMs = 60_000): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE worktree_leases
         SET expires_at = ?
         WHERE worktree_path = ? AND owner_execution_id = ? AND fencing_token = ? AND expires_at > ?`,
      )
      .run(now + ttlMs, worktreePath, ownerExecutionId, fencingToken, now);
    return res.changes > 0;
  }

  verifyWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken: number): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM worktree_leases WHERE worktree_path = ? AND owner_execution_id = ? AND fencing_token = ? AND expires_at > ?",
      )
      .get(worktreePath, ownerExecutionId, fencingToken, Date.now());
    return Boolean(row);
  }

  releaseWorktreeLease(worktreePath: string, ownerExecutionId: string, fencingToken?: number): boolean {
    const res =
      fencingToken !== undefined
        ? this.db
            .prepare(
              `UPDATE worktree_leases
               SET owner_execution_id = NULL, expires_at = NULL
               WHERE worktree_path = ? AND owner_execution_id = ? AND fencing_token = ?`,
            )
            .run(worktreePath, ownerExecutionId, fencingToken)
        : this.db
            .prepare(
              `UPDATE worktree_leases
               SET owner_execution_id = NULL, expires_at = NULL
               WHERE worktree_path = ? AND owner_execution_id = ?`,
            )
            .run(worktreePath, ownerExecutionId);
    return res.changes > 0;
  }

  recordSimIteration(input: {
    runId: string;
    executionId?: string | null;
    generation: number;
    iteration: number;
    attempt?: number;
    commitSha: string;
    manifest: Record<string, unknown>;
    runnerStatus: "completed" | "timeout" | "error" | "stalled";
    reportStatus: "valid" | "invalid" | "missing";
    passed: boolean | null;
    exploded: boolean | null;
    primaryMetricName?: string | null;
    primaryMetricValue?: number | null;
    metrics?: Record<string, number | null> | null;
    videoPath?: string | null;
    plots?: string[];
    keyframes?: string[];
    diagnostics?: string | null;
  }): SimIterationRow {
    const id = `sim_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const attempt = input.attempt ?? 1;
    this.db
      .prepare(
        `INSERT INTO sim_iterations(
          id, run_id, execution_id, generation, iteration, attempt, commit_sha, manifest_json,
          runner_status, report_status, passed, exploded, primary_metric_name, primary_metric_value,
          metrics_json, video_path, plots_json, keyframes_json, diagnostics, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.executionId ?? null,
        input.generation,
        input.iteration,
        attempt,
        input.commitSha,
        JSON.stringify(input.manifest),
        input.runnerStatus,
        input.reportStatus,
        input.passed === null ? null : input.passed ? 1 : 0,
        input.exploded === null ? null : input.exploded ? 1 : 0,
        input.primaryMetricName ?? null,
        input.primaryMetricValue ?? null,
        input.metrics ? JSON.stringify(input.metrics) : null,
        input.videoPath ?? null,
        JSON.stringify(input.plots ?? []),
        JSON.stringify(input.keyframes ?? []),
        input.diagnostics ?? null,
        now,
      );
    return this.db.prepare("SELECT * FROM sim_iterations WHERE id = ?").get(id) as SimIterationRow;
  }

  getSimIteration(simIterationId: string): SimIterationRow | undefined {
    return this.db.prepare("SELECT * FROM sim_iterations WHERE id = ?").get(simIterationId) as SimIterationRow | undefined;
  }

  listSimIterations(runId: string): SimIterationRow[] {
    return this.db
      .prepare("SELECT * FROM sim_iterations WHERE run_id = ? ORDER BY generation ASC, iteration ASC, attempt ASC")
      .all(runId) as SimIterationRow[];
  }

  appendRunEvent(runId: string, kind: string, payload: Record<string, unknown>): RunEventEnvelope {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE run_id = ?")
        .get(runId) as { max_seq: number };
      const seq = row.max_seq + 1;
      this.db
        .prepare("INSERT INTO run_events(run_id, seq, kind, payload_json) VALUES (?, ?, ?, ?)")
        .run(runId, seq, kind, JSON.stringify(payload));
      return { runId, seq, kind, payload };
    });
    return tx();
  }

  getLastRunEvent(runId: string): RunEventEnvelope | null {
    const row = this.db
      .prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1")
      .get(runId) as { run_id: string; seq: number; kind: string; payload_json: string } | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      seq: row.seq,
      kind: row.kind,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    };
  }

  listRunEventsAfter(runId: string, afterSeq = 0, limit = -1): RunEventEnvelope[] {
    const rows = this.db
      .prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(runId, afterSeq, limit) as Array<{ run_id: string; seq: number; kind: string; payload_json: string }>;
    return rows.map((r) => ({
      runId: r.run_id,
      seq: r.seq,
      kind: r.kind,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
    }));
  }
}
