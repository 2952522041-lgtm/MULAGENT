import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SimFlowStore, WorkflowRunRow } from "@simflow/db";
import {
  agentName,
  mentionedAgents,
  type RoomMessage,
  type RoomSender,
  type RoomTarget,
  type WorkflowGraphSpec,
  type WorkflowNodeSpec,
} from "@simflow/protocol";

export interface ClarificationExecutorFn {
  (opts: {
    run: WorkflowRunRow;
    node: WorkflowNodeSpec;
    roomDelta: RoomMessage[];
    turnId: string;
    addressedSeq?: number;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    externalTurnId?: string;
    text: string;
    reasoningSummary?: string;
    ackLost?: boolean;
    errorMessage?: string;
  }>;
}

export function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

export class ClarificationCoordinator {
  private transcriptWriteQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly store: SimFlowStore,
    private readonly deps: {
      runArtifactsBaseDir: (run: WorkflowRunRow) => string;
      runClarification?: ClarificationExecutorFn;
      emit: (runId: string, kind: string, payload: Record<string, unknown>) => void;
      cancelRunForReplan: (runId: string) => number;
    },
  ) {}

  private appendTranscriptExport(run: WorkflowRunRow, msg: RoomMessage): void {
    const prev = this.transcriptWriteQueues.get(run.id) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const baseDir = this.deps.runArtifactsBaseDir(run);
        const filePath = join(baseDir, "room_transcript.jsonl");
        await mkdir(baseDir, { recursive: true });
        if (!existsSync(filePath)) {
          const allMsgs = this.store.listRoomMessages(run.id, 0, msg.seq);
          const lines = allMsgs.map((m) => JSON.stringify(m)).join("\n") + (allMsgs.length ? "\n" : "");
          await writeFile(filePath, lines, "utf8");
        } else {
          await appendFile(filePath, `${JSON.stringify(msg)}\n`, "utf8");
        }
      })
      .catch(() => {
        // Non-fatal export error: SQLite remains the source of truth
      });
    this.transcriptWriteQueues.set(run.id, next);
    void next.finally(() => {
      if (this.transcriptWriteQueues.get(run.id) === next) {
        this.transcriptWriteQueues.delete(run.id);
      }
    });
  }

  async flushTranscripts(runId?: string): Promise<void> {
    if (runId) await this.transcriptWriteQueues.get(runId);
    else await Promise.all(this.transcriptWriteQueues.values());
  }

  postGroupMessage(input: {
    runId: string;
    sender: RoomSender;
    target: RoomTarget;
    content: string;
    kind?: RoomMessage["kind"];
    attachments?: string[];
    steeringMode?: "replan_now" | "defer_next_iteration";
  }): RoomMessage {
    const run = this.store.getRun(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);

    const defer = run.status === "running" && input.steeringMode === "defer_next_iteration";
    const msg = this.store.appendRoomMessage({
      runId: input.runId,
      sender: input.sender,
      target: input.target,
      kind: defer ? "deferred_requirement" : input.kind ?? "chat",
      content: input.content,
      attachments: input.attachments,
      deferredForNextIteration: defer,
    });

    this.appendTranscriptExport(run, msg);
    this.deps.emit(input.runId, "room_message", { message: msg, deferred: defer });

    if (run.status === "running" && input.steeringMode === "replan_now") {
      const nextGen = this.deps.cancelRunForReplan(input.runId);
      this.deps.emit(input.runId, "run_replan_triggered", { generation: nextGen, triggerSeq: msg.seq });
    }

    return msg;
  }

  async runClarificationRound(
    runId: string,
    target: RoomTarget,
    signal?: AbortSignal,
    addressedSeq?: number,
  ): Promise<RoomMessage[]> {
    if (!this.deps.runClarification) return [];
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const recipients = mentionedAgents(graph.nodes, "", target);
    const participants = graph.nodes.filter((n) => recipients.includes(n.id));

    const emitted: RoomMessage[] = [];
    for (const node of participants) {
      if (signal?.aborted) break;
      const prepared = this.store.prepareAgentTurnWithRoomDelta({
        runId,
        nodeId: node.id,
        iteration: run.current_iteration,
        ignoreDeferredCeiling: true,
        maxRoomSeq: addressedSeq,
        promptRef: node.role === "advisor" ? "advisor/room" : node.role === "watchdog" ? "watchdog/room" : undefined,
        promptSummary: `[群聊澄清] ${agentName(node)}`,
      });

      this.deps.emit(runId, "clarification_node_started", {
        nodeId: node.id,
        turnId: prepared.turnId,
        label: agentName(node),
      });

      let res: Awaited<ReturnType<ClarificationExecutorFn>>;
      const waitSeconds = node.config.timeoutSeconds ?? 300;
      const reminder = setTimeout(() => {
        if (signal?.aborted) return;
        this.postGroupMessage({
          runId,
          sender: "system",
          target: "all",
          content: `${agentName(node)} 已处理 ${waitSeconds} 秒，仍在回复。`,
        });
      }, waitSeconds * 1000);
      try {
        res = await this.deps.runClarification({
          run,
          node,
          roomDelta: this.store.listRoomMessages(runId, 0, prepared.toSeq),
          addressedSeq,
          turnId: prepared.turnId,
          signal,
        });
      } catch (error) {
        const aborted = Boolean(signal?.aborted);
        const reason = error instanceof Error ? error.message : String(error);
        this.store.markAgentTurnUnknownOrFailed(prepared.turnId, aborted ? "interrupted" : "failed");
        this.deps.emit(runId, "clarification_node_finished", {
          nodeId: node.id,
          turnId: prepared.turnId,
          ok: false,
          aborted,
          error: aborted ? undefined : reason,
        });
        if (!aborted) {
          this.deps.emit(runId, "turn_reconcile_required", { turnId: prepared.turnId, nodeId: node.id, reason });
          this.postGroupMessage({
            runId,
            sender: "system",
            target: "all",
            kind: "chat",
            content: `${agentName(node)} 群聊回复失败：${reason}`,
          });
        }
        if (aborted) break;
        continue;
      } finally {
        clearTimeout(reminder);
      }

      if (signal?.aborted) {
        this.store.markAgentTurnUnknownOrFailed(prepared.turnId, "interrupted");
        this.deps.emit(runId, "clarification_node_finished", {
          nodeId: node.id,
          turnId: prepared.turnId,
          ok: false,
          aborted: true,
        });
        break;
      }

      if (!res.ok || res.ackLost) {
        this.store.markAgentTurnUnknownOrFailed(prepared.turnId, res.ackLost ? "interrupted" : "failed");
        this.deps.emit(runId, "clarification_node_finished", {
          nodeId: node.id,
          turnId: prepared.turnId,
          ok: false,
          error: res.errorMessage,
        });
        this.deps.emit(runId, "turn_reconcile_required", {
          turnId: prepared.turnId,
          nodeId: node.id,
          reason: res.ackLost ? "receipt_lost" : res.errorMessage ?? "clarification_failed",
        });
        continue;
      }

      this.store.confirmAgentTurnDelivered({
        turnId: prepared.turnId,
        externalTurnId: res.externalTurnId ?? null,
        status: "done",
        responseText: res.text,
        reasoningSummary: res.reasoningSummary,
      });

      this.deps.emit(runId, "clarification_node_finished", { nodeId: node.id, turnId: prepared.turnId, ok: true });

      const reply = this.postGroupMessage({
        runId,
        sender: node.id,
        target: "all",
        kind: "clarification_q",
        content: res.text.trim() || `${agentName(node)} 已完成查看，暂无额外补充。`,
      });
      emitted.push(reply);
    }

    return emitted;
  }

  crystallizeConsensus(runId: string, consensusMarkdown: string): { version: number; path: string } {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const nextVer = run.consensus_version + 1;
    const baseDir = this.deps.runArtifactsBaseDir(run);
    const filename = `v${String(nextVer).padStart(2, "0")}.md`;
    const fullPath = join(baseDir, "consensus", filename);
    const msgs = this.store.listRoomMessages(runId);
    const maxSeq = msgs.at(-1)?.seq ?? 0;

    const header = `<!-- consensus_version: ${nextVer}; cutoff_room_seq: ${maxSeq} -->\n`;
    atomicWriteFile(fullPath, header + consensusMarkdown);

    const version = this.store.bumpConsensusVersion(runId, fullPath);
    this.deps.emit(runId, "consensus_updated", { version, path: fullPath, cutoffSeq: maxSeq });
    return { version, path: fullPath };
  }
}
