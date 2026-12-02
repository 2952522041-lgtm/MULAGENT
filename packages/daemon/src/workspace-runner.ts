import { dirname } from "node:path";
import { LocalCliAdapter, type AgentRuntimeAdapter, type SessionCreateOpts } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";
import { WorkspaceMcpServer } from "./workspace-mcp.js";
import { AgentTurnRunner } from "./agent-turn.js";
import type { WorkspaceEntry, UnifiedAgentEvent, WorkspaceTask } from "@simflow/protocol";

const TURN_OUTPUT_LIMIT = 120_000;

export function entryPrompt(entry: WorkspaceEntry): string {
  const comment = entry.inlineComment;
  if (!comment) return entry.text;
  return [
    `代码审阅 ${comment.filePath}:L${comment.startLine}-L${comment.endLine}（${comment.side === "old" ? "修改前" : "修改后"}）`,
    comment.codeSnippet, `用户意见：${entry.text}`,
  ].join("\n");
}

export interface WorkspaceJob {
  abort: AbortController;
  promise: Promise<void>;
  adapter?: AgentRuntimeAdapter;
  sessionId?: string;
  turnId?: string;
  accepting: boolean;
  steering: Promise<void>;
  startedAt: number;
  accounting: boolean;
  projectId: string;
  worker: boolean;
  rebuiltContext?: string;
}

export class WorkspaceRunner {
  private readonly latestSessions = new Map<string, { adapter: AgentRuntimeAdapter; epoch: number }>();

  private readonly mcp = new WorkspaceMcpServer();
  private readonly turns: AgentTurnRunner;
  private readonly outputs = new Map<string, { text: string; thinking: string }>();
  private readonly db: SimFlowStore["workspace"];

  constructor(store: SimFlowStore, private readonly changed: (workspaceId: string, taskId: string) => void,
    private readonly broadcast: (event: Record<string, unknown>) => void) {
    this.turns = new AgentTurnRunner();
    this.db = store.workspace;
  }

  private outputSequence = 0;

  liveOutput(taskId: string, withSequence = false) {
    return { ...this.outputs.get(taskId) ?? { text: "", thinking: "" }, ...(withSequence && { sequence: this.outputSequence }) };
  }

  private updateTask(task: WorkspaceTask, patch: Partial<WorkspaceTask>) {
    this.db.saveTask({ ...this.db.task(task.id)!, ...patch });
    this.changed(task.workspaceId, task.id);
  }

  private addEntry(workspaceId: string, entry: Parameters<SimFlowStore["workspace"]["addEntry"]>[0]) {
    this.db.addEntry(entry);
    this.changed(workspaceId, entry.taskId);
  }

  forget(taskId: string) { this.latestSessions.delete(taskId); this.mcp.revoke(taskId); }

  close() { return this.mcp.close(); }

  async open(task: WorkspaceTask, job: WorkspaceJob, adapter: AgentRuntimeAdapter, settings: SessionCreateOpts) {
    job.adapter = adapter;
    await adapter.start();
    job.abort.signal.throwIfAborted();
    const cached = this.latestSessions.get(task.id);
    if (settings.tools && adapter.supportsWorkspaceMcp &&
        (!task.sessionId || cached?.adapter !== adapter || cached.epoch !== adapter.connectionEpoch)) {
      settings.workspaceMcp = await this.mcp.register(task.id, settings.tools);
    }
    let sessionId = task.sessionId;
    if (!sessionId) {
      sessionId = await adapter.createSession(settings);
    } else if (cached?.adapter !== adapter || cached.epoch !== adapter.connectionEpoch) {
      if (adapter instanceof LocalCliAdapter) {
        job.rebuiltContext = this.db.entries(task.id).filter(entry =>
          ["user", "lead", "agent", "report", "question"].includes(entry.kind) && (entry.delivery === null || entry.delivery === "delivered"),
        ).slice(-24).map(entry => `${entry.kind} ${entryPrompt(entry).slice(-1600)}`).join("\n").slice(-12_000);
        this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: "已从本地记录恢复该 CLI 的最近会话上下文。" });
        sessionId = await adapter.createSession(settings);
      } else {
        await adapter.resumeSession(sessionId, settings);
      }
      if (task.member.model || task.member.effort) {
        await adapter.updateSessionModel(sessionId, task.member.model, task.member.effort || undefined);
      }
    }
    this.latestSessions.set(task.id, { adapter, epoch: adapter.connectionEpoch });
    job.sessionId = sessionId;
    return sessionId;
  }

  steer(task: WorkspaceTask, job: WorkspaceJob): void {
    if (!job.accepting || !job.adapter?.steerTurn || !job.turnId || !job.sessionId) return;
    job.steering = job.steering.then(async () => {
      for (const entry of this.db.pending(task.id)) {
        if (!job.accepting || job.abort.signal.aborted) break;
        this.db.entryDelivery(entry, "sending");
        this.changed(task.workspaceId, task.id);
        try {
          const who = entry.kind === "user" ? "用户" : "Lead";
          await job.adapter!.steerTurn!(job.sessionId!, job.turnId!, `${who}追加要求\n${entryPrompt(entry)}`, `simflow-${entry.seq}`);
          this.db.entryDelivery(entry, "delivered");
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (/no active turn|no turn is active|turn.*not (?:found|active|in progress)|active turn.*(?:mismatch|does not match)|expected (?:active )?turn.*(?:mismatch|found)/i.test(detail) &&
              !job.abort.signal.aborted) {
            this.db.entryDelivery(entry, "queued");
            this.changed(task.workspaceId, task.id);
            break;
          }
          this.db.entryDelivery(entry, "failed", detail);
        }
        this.changed(task.workspaceId, task.id);
      }
    });
  }


  async run(task: WorkspaceTask, job: WorkspaceJob, queued: WorkspaceEntry[], prompt: string) {
    const { signal } = job.abort;
    this.db.transaction(() => {
      for (const entry of queued) this.db.entryDelivery(entry, "sending");
    });
    this.changed(task.workspaceId, task.id);
    const streaming = this.turnOutput(task);
    let acknowledged = false;
    let began = false;
    const delivered = () => {
      if (acknowledged) return;
      acknowledged = true;
      this.db.transaction(() => {
        for (const entry of queued) this.db.entryDelivery(entry, "delivered");
      });
      if (queued.length) this.changed(task.workspaceId, task.id);
    };
    const turnStarted = (turnId: string) => {
      job.turnId = turnId;
      if (!began) {
        began = true;
        this.updateTask(task, { turnId, lastActivityAt: Date.now() });
      }
    };

    let reply: Extract<UnifiedAgentEvent, { type: "turn_complete" }>;
    job.accepting = true;
    try {
      reply = await this.turns.runTurn({
        adapter: job.adapter!, sessionId: task.sessionId!, signal,
        onTurnAccepted: id => {
          if (!job.accepting) return;
          turnStarted(id);
          const effective = job.adapter!.getSessionModel?.(task.sessionId!);
          if (effective?.model || effective?.effort) {
            const latest = this.db.task(task.id)!;
            this.updateTask(latest, {
              effectiveModel: effective.model ?? latest.effectiveModel,
              effectiveEffort: effective.effort ?? latest.effectiveEffort,
            });
          }
          if (job.adapter!.steerTurn) {
            delivered();
            this.steer(task, job);
          }
        },
        onEvent: event => {
          if (event.type === "turn_started") {
            turnStarted(event.turnId);
            this.steer(task, job);
          }
          streaming.event(event);
        },
        readOnlyDiscussion: task.member.capability === "read",
        readOnlyRoot: task.worktreePath && task.member.role === "reviewer" ? dirname(task.worktreePath) : task.worktreePath ?? undefined,
      }, prompt, task.member.model || undefined, task.member.effort || undefined);
      delivered();
    } catch (error) {
      if (!acknowledged) {
        const detail = error instanceof Error ? error.message : String(error);
        this.db.transaction(() => {
          for (const entry of queued) this.db.entryDelivery(entry, "failed", detail);
        });
        this.changed(task.workspaceId, task.id);
      }
      throw error;
    } finally {
      job.accepting = false;
      await job.steering;
      streaming.flush();
      this.outputs.delete(task.id);
    }
    signal.throwIfAborted();
    if (reply.finalText.trim()) {
      const final = reply.finalText.slice(0, TURN_OUTPUT_LIMIT);
      if (!streaming.text()) this.addEntry(task.workspaceId, { taskId: task.id, kind: "agent", text: final });
      else if (!streaming.text().includes(final)) {
        this.addEntry(task.workspaceId, { taskId: task.id, kind: "agent", text: final });
      }
    }
    return reply;
  }

  private turnOutput(task: WorkspaceTask) {
    const pending = { text: "", thinking: "" };
    this.outputs.set(task.id, pending);
    let text = "";
    const broadcast = (channel: "text" | "thinking" | "clear", chunk = "") => {
      this.broadcast({ type: "workspace_output", workspaceId: task.workspaceId, taskId: task.id, channel, chunk, sequence: ++this.outputSequence,
        offset: channel === "clear" ? 0 : pending[channel].length - chunk.length });
    };
    let lastActivity = Date.now();
    const touch = (activitySummary?: string) => {
      lastActivity = Date.now();
      this.updateTask(task, { lastActivityAt: lastActivity, ...(activitySummary && { activitySummary }) });
    };
    const flush = () => {
      if (pending.thinking) this.addEntry(task.workspaceId, { taskId: task.id, kind: "thinking", text: pending.thinking });
      if (pending.text) this.addEntry(task.workspaceId, { taskId: task.id, kind: "agent", text: pending.text });
      pending.text = "";
      pending.thinking = "";
      broadcast("clear");
    };
    const event = (message: UnifiedAgentEvent) => {
      if (message.type === "text_delta" && text.length < TURN_OUTPUT_LIMIT) {
        const chunk = message.text.slice(0, TURN_OUTPUT_LIMIT - text.length);
        text += chunk;
        pending.text += chunk;
        broadcast("text", chunk);
        if (Date.now() - lastActivity >= 5000) touch("正在回复");
      } else if (message.type === "tool_call_start" || message.type === "tool_call_end") {
        flush();
        this.addEntry(task.workspaceId, {
          taskId: task.id, kind: "output",
          tool: { id: JSON.stringify([message.turnId, message.callId]), phase: message.type === "tool_call_start" ? "start" : "end",
            ok: message.type === "tool_call_end" ? message.ok : undefined },
          text: message.type === "tool_call_start"
            ? `$ ${message.toolName} ${JSON.stringify(message.args).slice(0, 1200)}`
            : `${message.ok ? "✓" : "!"} ${message.outputSummary.slice(0, 3200)}`,
        });
        touch(message.type === "tool_call_start" ? message.toolName : message.ok ? "工具执行完成" : "工具执行失败");
      } else if (message.type === "thinking_delta") {
        const chunk = message.text.slice(0, TURN_OUTPUT_LIMIT - pending.thinking.length);
        pending.thinking += chunk;
        if (chunk) broadcast("thinking", chunk);
        if (Date.now() - lastActivity >= 5000) touch("正在思考");
      }
    };
    return { event, flush, text: () => text };
  }
}
