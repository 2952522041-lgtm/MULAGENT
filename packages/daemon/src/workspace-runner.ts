import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { strictApproval } from "./workspace-approval.js";
import { LocalCliAdapter, type AgentRuntimeAdapter, type SessionCreateOpts } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";
import { WorkspaceMcpServer } from "./workspace-mcp.js";
import { AgentTurnRunner } from "./agent-turn.js";
import type { WorkspaceApproval, WorkspaceEntry, UnifiedAgentEvent, WorkspaceTask } from "@simflow/protocol";

const TURN_OUTPUT_LIMIT = 120_000;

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
  private readonly grants = new Map<string, Set<string>>();
  private readonly approvals = new Map<string, { view: WorkspaceApproval; workspaceId: string; job: WorkspaceJob;
    key?: string; providerId: string; epoch: number; adapter: AgentRuntimeAdapter }>();
  private readonly turns: AgentTurnRunner;
  private readonly outputs = new Map<string, { text: string; thinking: string }>();
  private readonly db: SimFlowStore["workspace"];

  constructor(store: SimFlowStore, private readonly changed: (workspaceId: string, taskId: string) => void,
    private readonly broadcast: (event: Record<string, unknown>) => void) {
    this.turns = new AgentTurnRunner(store, {});
    this.db = store.workspace;
  }

  pendingApprovals(workspaceId: string) {
    return [...this.approvals.values()].filter(item => item.workspaceId === workspaceId).map(item => item.view);
  }

  async approve(workspaceId: string, taskId: string, approvalId: string, allow: boolean, remember = false, instruction?: string) {
    const item = this.approvals.get(approvalId);
    if (!item || item.workspaceId !== workspaceId || item.view.taskId !== taskId || item.epoch !== item.adapter.connectionEpoch ||
        item.job.abort.signal.aborted || !item.job.accepting) throw new Error("审批已过期，请刷新");
    if (remember && (!allow || !item.key)) throw new Error("该请求只能单次审批");
    this.approvals.delete(approvalId);
    this.changed(workspaceId, taskId);
    try {
      if (!allow && instruction?.trim()) {
        this.db.addEntry({ taskId, text: instruction.trim(), kind: "user", delivery: "queued", requestId: "approval:" + approvalId });
        this.steer(this.db.task(taskId)!, item.job);
      }
      await item.adapter.respondApproval(item.providerId, { action: allow ? "allow_once" : "deny" });
    } catch (error) {
      item.job.abort.abort(new Error("审批回执未送达"));
      throw error;
    }
    if (remember && item.key) this.grants.get(taskId)?.add(item.key);
    this.addEntry(workspaceId, { taskId, kind: "system", text: `${remember ? "本会话允许同类" : allow ? "用户允许一次" : "用户拒绝"}：${item.view.detail}` });
    return { ok: true };
  }

  liveOutput(taskId: string) {
    return { ...this.outputs.get(taskId) ?? { text: "", thinking: "" } };
  }

  private updateTask(task: WorkspaceTask, patch: Partial<WorkspaceTask>) {
    this.db.saveTask({ ...this.db.task(task.id)!, ...patch });
    this.changed(task.workspaceId, task.id);
  }

  private addEntry(workspaceId: string, entry: Parameters<SimFlowStore["workspace"]["addEntry"]>[0]) {
    this.db.addEntry(entry);
    this.changed(workspaceId, entry.taskId);
  }

  forget(taskId: string) { this.grants.delete(taskId); this.latestSessions.delete(taskId); this.mcp.revoke(taskId); }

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
        ).slice(-24).map(entry => `${entry.kind} ${entry.text.slice(-1600)}`).join("\n").slice(-12_000);
        this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: "已从本地记录恢复该 CLI 的最近会话上下文。" });
        sessionId = await adapter.createSession(settings);
      } else {
        await adapter.resumeSession(sessionId, settings);
      }
      if (task.member.model || task.member.effort) {
        await adapter.updateSessionModel(sessionId, task.member.model, task.member.effort || undefined);
      }
    }
    if (!task.sessionId || cached?.adapter !== adapter || cached.epoch !== adapter.connectionEpoch || sessionId !== task.sessionId) this.grants.set(task.id, new Set());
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
          await job.adapter!.steerTurn!(job.sessionId!, job.turnId!, `${who}追加要求\n${entry.text}`, `simflow-${entry.seq}`);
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


  async run(task: WorkspaceTask, job: WorkspaceJob, queued: WorkspaceEntry[], prompt: string, strict: boolean, images: string[]) {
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
        this.db.startTurn(task.id, turnId);
        this.updateTask(task, { turnId, lastActivityAt: Date.now() });
      }
    };

    let reply: Extract<UnifiedAgentEvent, { type: "turn_complete" }>;
    let usage: typeof reply.usage;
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
        onApproval: strict ? event => {
          const policy = strictApproval(task, event);
          if (policy.allow !== undefined || policy.key && this.grants.get(task.id)?.has(policy.key)) {
            const decision = policy.allow === false ? "deny" : "allow_once";
            this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: `策略${decision === "deny" ? "拒绝" : "允许"}：${policy.reason ?? event.detail}` });
            void job.adapter!.respondApproval(event.approvalId, { action: decision }).catch(() => job.abort.abort(new Error("审批回执未送达")));
            return;
          }
          const id = randomUUID();
          const detail = [event.command, event.detail, ...(event.targetPaths ?? [])].filter(Boolean).join("\n").slice(0, 16000);
          const view = { id, taskId: task.id, kind: event.kind, detail, canRemember: !!policy.key };
          this.approvals.set(id, { view, key: policy.key, workspaceId: task.workspaceId, job, providerId: event.approvalId,
            epoch: event.connectionEpoch, adapter: job.adapter! });
          this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: `等待工具审批：${detail}` });
          this.broadcast({ type: "workspace_attention", workspaceId: task.workspaceId, taskId: task.id,
            title: "开发任务等待工具审批", body: task.brief.title });
        } : undefined,
      }, prompt, task.member.model || undefined, task.member.effort || undefined, images);
      usage = reply.usage;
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
      for (const [id, pending] of this.approvals) {
        if (pending.job !== job) continue;
        this.approvals.delete(id);
        if (pending.epoch === pending.adapter.connectionEpoch) {
          await pending.adapter.respondApproval(pending.providerId, { action: "deny" }).catch(() => {});
        }
        this.changed(task.workspaceId, task.id);
      }
      await job.steering;
      streaming.flush();
      this.outputs.delete(task.id);
      if (job.turnId) this.db.finishTurn(task.id, job.turnId, usage);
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
      this.broadcast({ type: "workspace_output", workspaceId: task.workspaceId, taskId: task.id, channel, chunk,
        offset: channel === "clear" ? 0 : pending[channel].length - chunk.length });
    };
    let lastActivity = Date.now();
    const touch = () => {
      lastActivity = Date.now();
      this.updateTask(task, { lastActivityAt: lastActivity });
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
        if (Date.now() - lastActivity >= 5000) touch();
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
        touch();
      } else if (message.type === "thinking_delta") {
        const chunk = message.text.slice(0, TURN_OUTPUT_LIMIT - pending.thinking.length);
        pending.thinking += chunk;
        if (chunk) broadcast("thinking", chunk);
        if (Date.now() - lastActivity >= 5000) touch();
      }
    };
    return { event, flush, text: () => text };
  }
}
