import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { RoomMessage, RoomMessageKind, RoomSender, RoomTarget } from "@simflow/protocol";
import type { AgentTurnRow, NodeSessionRow, WorkflowRunRow } from "../types.js";

export class RoomTurnsRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly getRun: (id: string) => WorkflowRunRow | undefined,
  ) {}

  getNodeSession(runId: string, nodeId: string): NodeSessionRow | undefined {
    return this.db
      .prepare("SELECT * FROM node_sessions WHERE run_id = ? AND node_id = ?")
      .get(runId, nodeId) as NodeSessionRow | undefined;
  }

  listNodeSessions(runId: string): NodeSessionRow[] {
    return this.db.prepare("SELECT * FROM node_sessions WHERE run_id = ?").all(runId) as NodeSessionRow[];
  }

  updateNodeSessionModel(
    runId: string,
    nodeId: string,
    modelId: string,
    effort: string | null,
    runtime?: NodeSessionRow["runtime"],
  ): void {
    this.db
      .prepare(`UPDATE node_sessions SET
        external_session_id = CASE WHEN runtime != COALESCE(?, runtime) THEN NULL ELSE external_session_id END,
        runtime = COALESCE(?, runtime), model_id = ?, reasoning_effort = ? WHERE run_id = ? AND node_id = ?`)
      .run(runtime ?? null, runtime ?? null, modelId, effort, runId, nodeId);
  }

  bindExternalSessionId(runId: string, nodeId: string, externalSessionId: string, runtime?: NodeSessionRow["runtime"]): void {
    this.db
      .prepare(`UPDATE node_sessions SET external_session_id = ?, last_synced_room_seq = 0
        WHERE run_id = ? AND node_id = ? AND external_session_id IS NOT ? AND runtime = COALESCE(?, runtime)`)
      .run(externalSessionId, runId, nodeId, externalSessionId, runtime ?? null);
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
    const id = `msg_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE run_id = ?")
        .get(input.runId) as { max_seq: number };
      const seq = maxRow.max_seq + 1;
      this.db
        .prepare(
          `INSERT INTO room_messages(id, run_id, seq, sender, target, kind, content, attachments_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          seq,
          input.sender,
          input.target,
          input.kind,
          input.content,
          JSON.stringify(input.attachments ?? []),
          now,
        );

      if (input.deferredForNextIteration) {
        this.db
          .prepare(
            `UPDATE workflow_runs
             SET deferred_room_seq_ceiling = COALESCE(deferred_room_seq_ceiling, ?), updated_at = ?
             WHERE id = ?`,
          )
          .run(seq - 1, now, input.runId);
      }

      return {
        id,
        runId: input.runId,
        seq,
        sender: input.sender,
        target: input.target,
        kind: input.kind,
        content: input.content,
        attachments: input.attachments ?? [],
        createdAt: now,
      } satisfies RoomMessage;
    });
    return tx();
  }

  firstFollowUpRoomSeq(runId: string): number | null {
    const run = this.getRun(runId);
    if (run && run.last_terminal_room_seq !== null) {
      const indexed = this.db
        .prepare(
          `SELECT seq FROM room_messages
           WHERE run_id = ? AND seq > ? AND sender = 'user' AND COALESCE(kind, 'chat') <> 'advisor_question'
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(runId, run.last_terminal_room_seq) as { seq: number } | undefined;
      return indexed?.seq ?? null;
    }
    return null;
  }

  listRoomMessages(runId: string, afterSeq = 0, maxSeq?: number): RoomMessage[] {
    const rows =
      maxSeq !== undefined
        ? (this.db
            .prepare("SELECT * FROM room_messages WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC")
            .all(runId, afterSeq, maxSeq) as Array<Record<string, unknown>>)
        : (this.db
            .prepare("SELECT * FROM room_messages WHERE run_id = ? AND seq > ? ORDER BY seq ASC")
            .all(runId, afterSeq) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      seq: Number(r.seq),
      sender: r.sender as RoomSender,
      target: r.target as RoomTarget,
      kind: r.kind as RoomMessageKind,
      content: String(r.content),
      attachments: r.attachments_json ? (JSON.parse(String(r.attachments_json)) as string[]) : [],
      createdAt: Number(r.created_at),
    }));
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
    const turnId = `turn_${randomUUID().slice(0, 10)}`;
    const now = Date.now();

    const tx = this.db.transaction(() => {
      const run = this.getRun(input.runId);
      if (!run) throw new Error(`Run not found: ${input.runId}`);
      const sess = this.getNodeSession(input.runId, input.nodeId);
      if (!sess) throw new Error(`Node session not found: ${input.runId}/${input.nodeId}`);

      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE run_id = ?")
        .get(input.runId) as { max_seq: number };
      const ceiling =
        !input.ignoreDeferredCeiling && run.deferred_room_seq_ceiling !== null
          ? Math.min(maxRow.max_seq, run.deferred_room_seq_ceiling)
          : maxRow.max_seq;
      const toSeq = Math.min(ceiling, input.maxRoomSeq ?? ceiling);
      const fromSeq = Math.min(sess.last_synced_room_seq, toSeq);
      const deltaMessages = toSeq > fromSeq ? this.listRoomMessages(input.runId, fromSeq, toSeq) : [];

      this.db
        .prepare(
          `INSERT INTO agent_turns(
            id, run_id, node_id, execution_id, generation, iteration,
            room_seq_from, room_seq_to, consensus_version, prompt_ref, prompt_summary,
            status, started_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?)`,
        )
        .run(
          turnId,
          input.runId,
          input.nodeId,
          input.executionId ?? null,
          run.generation,
          input.iteration,
          fromSeq,
          toSeq,
          run.consensus_version,
          input.promptRef ?? null,
          input.promptSummary,
          now,
        );

      return { turnId, fromSeq, toSeq, consensusVersion: run.consensus_version, deltaMessages };
    });
    return tx();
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
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const turn = this.db.prepare("SELECT * FROM agent_turns WHERE id = ?").get(input.turnId) as
        | AgentTurnRow
        | undefined;
      if (!turn) throw new Error(`AgentTurn not found: ${input.turnId}`);

      const nextStatus = input.status ?? "running";
      const finishedAt =
        nextStatus === "done" || nextStatus === "failed" || nextStatus === "interrupted" ? now : turn.finished_at;

      this.db
        .prepare(
          `UPDATE agent_turns
           SET external_turn_id = COALESCE(?, external_turn_id),
               status = ?,
               response_text = COALESCE(?, response_text),
               reasoning_summary = COALESCE(?, reasoning_summary),
               tool_calls_json = COALESCE(?, tool_calls_json),
               diff_patch = COALESCE(?, diff_patch),
               commit_sha = COALESCE(?, commit_sha),
               finished_at = ?
           WHERE id = ?`,
        )
        .run(
          input.externalTurnId ?? null,
          nextStatus,
          input.responseText ?? null,
          input.reasoningSummary ?? null,
          input.toolCalls ? JSON.stringify(input.toolCalls) : null,
          input.diffPatch ?? null,
          input.commitSha ?? null,
          finishedAt,
          input.turnId,
        );

      if ((nextStatus === "running" || nextStatus === "done") && turn.room_seq_to !== null) {
        this.db
          .prepare(
            `UPDATE node_sessions
             SET last_synced_room_seq = MAX(last_synced_room_seq, ?)
             WHERE run_id = ? AND node_id = ?`,
          )
          .run(turn.room_seq_to, turn.run_id, turn.node_id);
      }
    });
    tx();
  }

  markAgentTurnUnknownOrFailed(turnId: string, status: "interrupted" | "failed"): void {
    this.db
      .prepare("UPDATE agent_turns SET status = ?, finished_at = ? WHERE id = ?")
      .run(status, Date.now(), turnId);
  }

  failExecutionTurn(executionId: string): void {
    this.db
      .prepare(`UPDATE agent_turns SET status = 'failed', finished_at = ? WHERE execution_id = ? AND status IN ('prepared', 'running')`)
      .run(Date.now(), executionId);
  }

  listAgentTurns(runId: string, nodeId?: string): AgentTurnRow[] {
    if (nodeId) {
      return this.db
        .prepare("SELECT * FROM agent_turns WHERE run_id = ? AND node_id = ? ORDER BY started_at ASC, rowid ASC")
        .all(runId, nodeId) as AgentTurnRow[];
    }
    return this.db
      .prepare("SELECT * FROM agent_turns WHERE run_id = ? ORDER BY started_at ASC, rowid ASC")
      .all(runId) as AgentTurnRow[];
  }
}
