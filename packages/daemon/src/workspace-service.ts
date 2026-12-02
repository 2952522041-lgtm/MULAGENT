import { newWorkspaceTask, recordDispatch, scheduleWorkers, scopePath, TERMINAL, validateAssignment } from "./workspace-scheduler.js";
import { WorkspaceEvaluations } from "./workspace-evaluation.js";
import { WorkspaceRunner, type WorkspaceJob } from "./workspace-runner.js";
import { createCandidate, mergeCandidate, prepareReviewEvidence, validateCandidate } from "./workspace-integrator.js";
import { readRepoProfile } from "./repo-profile.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ShellCheckRunner, type AgentRuntimeAdapter, type SessionCreateOpts } from "@simflow/adapters";
import type { ProjectRow, SimFlowStore } from "@simflow/db";
import {
  WorkspaceActionSchema, type RpcParams, type Workspace,
  type WorkspaceAction, type WorkspaceCandidate, type WorkspaceEntry,
  type WorkspaceTask, type WorkspaceTeam,
} from "@simflow/protocol";
import { WorkspaceScopeError, type WorktreeManager } from "@simflow/worktree";
import type { AgentRegistry } from "./agent-registry.js";
import { AgentTurnRunner, UnconfirmedTurnError } from "./agent-turn.js";
import { defaultWorkspaceTeam, leadPrompt, parseWorkspaceAction, workerPrompt, workspaceTools } from "./workspace-prompts.js";


const MERGED_OR_CLOSED = new Set<Workspace["status"]>(["merged", "cancelled", "finished"]);
const MALFORMED = "会话未返回有效的任务动作。请按提示以一个 JSON 动作结束。";
const SHUTDOWN = "后台已退出，执行停止位置待确认。";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const fingerprint = (tasks: WorkspaceTask[]) => JSON.stringify(tasks.map(task => [task.id, task.status, task.finishedAt]));

interface WorkspaceServiceOptions {
  store: SimFlowStore;
  worktrees: WorktreeManager;
  registry: AgentRegistry;
  readOnlyAgy?: AgentRuntimeAdapter;
  dataDir: string;
  broadcast: (event: Record<string, unknown>) => void;
}

export class WorkspaceService {
  private readonly jobs = new Map<string, WorkspaceJob>();
  private readonly deletions = new Map<string, Promise<{ ok: boolean }>>();
  private readonly scheduled = new Set<string>();
  private readonly merging = new Map<string, Promise<Workspace>>();
  private readonly checks = new ShellCheckRunner();
  private readonly evaluations: WorkspaceEvaluations;
  private readonly runner: WorkspaceRunner;
  private readonly meetingRounds = new Map<string, { speaker: string; done: Promise<void> }>();
  private readonly meetingAbort = new AbortController();
  private closing = false;

  constructor(private readonly options: WorkspaceServiceOptions) {
    this.evaluations = new WorkspaceEvaluations(this.db, options.dataDir, options.worktrees, this.checks, id => this.changed(id));
    this.db.interruptEvaluations();
    this.runner = new WorkspaceRunner(options.store, (workspaceId, taskId) => this.changed(workspaceId, taskId), options.broadcast);
    this.db.transaction(() => {
      this.db.failUnconfirmedDelivery();
      for (const workspace of this.db.recoverable()) {
        let interrupted = false;
        for (const task of this.db.tasks(workspace.id)) {
          if (!["running", "validating", "stopping"].includes(task.status)) continue;
          interrupted = true;
          if (task.turnId) this.db.finishTurn(task.id, task.turnId, undefined, task.lastActivityAt ?? Date.now());
          this.db.saveTask({ ...task, status: "interrupted", reason: SHUTDOWN, finishedAt: Date.now(), activeSince: null,
            activeMs: task.activeMs + (task.activeSince && task.lastActivityAt ? Math.max(0, task.lastActivityAt - task.activeSince) : 0) });
          this.db.addEntry({ taskId: task.id, kind: "system", text: SHUTDOWN });
        }
        if (interrupted && !MERGED_OR_CLOSED.has(workspace.status)) this.db.saveWorkspace({ ...workspace, status: "interrupted", updatedAt: Date.now() });
      }
    });
  }

  private get db() { return this.options.store.workspace; }

  private project(id: string): ProjectRow {
    const project = this.options.store.getProject(id);
    if (!project) throw new Error("找不到该项目");
    return project;
  }

  private getWorkspace(id: string): Workspace {
    const workspace = this.db.workspace(id);
    if (!workspace) throw new Error("找不到该开发任务");
    return workspace;
  }

  private getTask(id: string, taskId: string): WorkspaceTask {
    const task = this.db.task(taskId);
    if (!task || task.workspaceId !== id) throw new Error("找不到该执行会话");
    return task;
  }

  private changed(workspaceId: string, taskId?: string): void {
    const projectId = taskId ? undefined : this.db.workspace(workspaceId)?.projectId;
    this.options.broadcast({ type: "workspace_changed", workspaceId, taskId, projectId });
  }

  private saveWorkspace(workspace: Workspace, patch: Partial<Workspace>): Workspace {
    const result = this.db.saveWorkspace({ ...workspace, ...patch, updatedAt: Date.now() });
    this.changed(result.id);
    return result;
  }

  private saveTask(task: WorkspaceTask, patch: Partial<WorkspaceTask>): WorkspaceTask {
    const result = this.db.saveTask({ ...task, ...patch });
    this.changed(task.workspaceId, task.id);
    if (task.status !== result.status && (result.status === "waiting_user" || result.status === "failed")) {
      this.options.broadcast({ type: "workspace_attention", workspaceId: task.workspaceId, taskId: task.id,
        title: result.status === "waiting_user" ? "开发任务等待答复" : "开发任务执行失败", body: task.brief.title });
    }
    return result;
  }

  private addEntry(workspaceId: string, entry: Parameters<typeof this.db.addEntry>[0]): WorkspaceEntry {
    const result = this.db.addEntry(entry);
    this.changed(workspaceId, entry.taskId);
    return result;
  }

  async repoProfile(projectId: string) {
    const { files, recommendedCommand } = await readRepoProfile(this.project(projectId).repo_path);
    return { files, recommendedCommand };
  }

  team(projectId: string): WorkspaceTeam {
    this.project(projectId);
    return this.db.team(projectId) ?? defaultWorkspaceTeam();
  }

  saveTeam(projectId: string, team: WorkspaceTeam): WorkspaceTeam {
    this.project(projectId);
    this.db.saveTeam(projectId, team);
    this.options.broadcast({ type: "workspace_team_changed", projectId });
    this.scheduleProject(projectId);
    return team;
  }

  list(projectId: string): Workspace[] {
    this.project(projectId);
    return this.db.list(projectId);
  }

  meetingState(projectId: string) {
    this.project(projectId);
    return { messages: this.db.meeting(projectId), speaker: this.meetingRounds.get(projectId)?.speaker ?? null };
  }

  private meetingChanged(projectId: string) {
    this.options.broadcast({ type: "meeting_changed", projectId });
  }

  private meetingContext(projectId: string) {
    const messages = this.db.meeting(projectId);
    const lastHandoff = messages.reduce((seq, message) => message.kind === "handoff" ? message.seq : seq, 0);
    return messages.filter(m => m.seq > lastHandoff && (m.kind === "user" || m.kind === "agent"))
      .map(m => `${m.author} › ${m.text}`).join("\n\n");
  }

  meetingSend({ projectId, text, memberIds, requestId }: RpcParams<"meeting/send">) {
    const project = this.project(projectId);
    if (this.db.meetingRequest(projectId, requestId)) return { ok: true };
    if (this.meetingRounds.has(projectId)) throw new Error("请等待本轮成员发言结束");
    const team = this.team(projectId);
    const speakers = [...new Set(memberIds)].map(id => {
      const member = team.members.find(m => m.id === id);
      if (!member) throw new Error("讨论成员已变更，请重新选择");
      if (!["codex", "agy", "cli:claude", "cli:gemini"].includes(member.runtime)) throw new Error(`${member.name} 的 CLI 不支持只读讨论`);
      return member;
    }).sort((a, b) => Number(a.role === "lead") - Number(b.role === "lead"));
    this.db.addMeetingMessage(projectId, { kind: "user", author: "你", text }, requestId);
    const round = { speaker: speakers[0]!.name, done: Promise.resolve() };
    this.meetingRounds.set(projectId, round);
    const signal = this.meetingAbort.signal;
    round.done = (async () => {
      const turns = new AgentTurnRunner(this.options.store, {});
      for (const member of speakers) {
        if (signal.aborted) break;
        round.speaker = member.name;
        this.meetingChanged(projectId);
        try {
          const adapter = member.runtime === "agy" ? this.options.readOnlyAgy : this.options.registry.get(member.runtime);
          if (!adapter) throw new Error("当前 CLI 尚未配置只读讨论模式");
          await adapter.start();
          signal.throwIfAborted();
          const sessionId = await adapter.createSession({ cwd: project.repo_path, sandboxMode: "read-only", approvalPolicy: "never",
            mode: "plan", model: member.model || undefined, effort: member.effort || undefined });
          signal.throwIfAborted();
          const prompt = [`你是项目讨论中的${member.name}。职责：${member.instructions}`, team.sharedInstructions,
            "当前仅讨论方案，不修改仓库、不执行开发、不派工。回应用户及前面成员的意见，说明取舍。Lead 请总结共识和待定问题。直接用自然语言发言。",
            this.meetingContext(projectId).slice(-32000)].filter(Boolean).join("\n\n");
          const reply = await turns.runTurn({ adapter, sessionId, signal, readOnlyDiscussion: true, onEvent: () => {} },
            prompt, member.model || undefined, member.effort || undefined);
          if (!reply.finalText.trim()) throw new Error(reply.finalText || "讨论未收到完整回复");
          this.db.addMeetingMessage(projectId, { kind: "agent", author: member.name, text: reply.finalText });
        } catch (err) {
          this.db.addMeetingMessage(projectId, { kind: "error", author: member.name, text: errorText(err) });
        }
      }
    })().finally(() => { this.meetingRounds.delete(projectId); this.meetingChanged(projectId); });
    return { ok: true };
  }

  meetingHandoff({ projectId, goal, through, requestId }: RpcParams<"meeting/handoff">) {
    const old = this.db.meetingRequest(projectId, requestId);
    if (old?.workspaceId) return this.state(old.workspaceId);
    const last = this.db.meeting(projectId).at(-1);
    if (this.meetingRounds.has(projectId) || !last || last.seq !== through || last.kind === "handoff")
      throw new Error("请在本轮讨论结束后确认最新结论");
    const context = this.meetingContext(projectId).slice(-11000);
    const state = this.db.transaction(() => {
      const result = this.start({ projectId, goal: `${goal}\n\n项目群聊记录（最近讨论）\n${context}`, requireReview: false, requestId });
      this.db.addMeetingMessage(projectId, { kind: "handoff", author: "你", text: goal, workspaceId: result.workspace.id }, requestId);
      return result;
    });
    this.meetingChanged(projectId);
    return state;
  }

  approve({ workspaceId, taskId, approvalId, allow }: RpcParams<"workspace/approve">) {
    return this.runner.approve(workspaceId, taskId, approvalId, allow);
  }

  state(workspaceId: string) {
    return { workspace: this.getWorkspace(workspaceId), tasks: this.db.tasks(workspaceId), hasEvaluations: this.db.hasEvaluations(workspaceId), approvals: this.runner.pendingApprovals(workspaceId) };
  }

  liveOutput(workspaceId: string, taskId: string) {
    this.getTask(workspaceId, taskId);
    return this.runner.liveOutput(taskId);
  }

  history(workspaceId: string, taskId: string, afterSeq = 0): WorkspaceEntry[] {
    this.getTask(workspaceId, taskId);
    return this.db.entries(taskId, afterSeq);
  }

  start({ projectId, goal, requireReview, requestId }: RpcParams<"workspace/start">) {
    const team = this.team(projectId);
    const existing = this.db.workspace(requestId);
    if (existing) {
      if (existing.projectId !== projectId || existing.goal !== goal || (existing.initialRequireReview ?? existing.requireReview) !== (requireReview ?? false)) {
        throw new Error("此开工请求已用于另一个目标");
      }
      return this.state(existing.id);
    }
    if (requireReview && !team.members.some(member => member.role === "reviewer")) throw new Error("请先在项目团队中配置审查员");
    const now = Date.now();
    const member = team.members.find(item => item.role === "lead")!;
    const lead = newWorkspaceTask(requestId, member, {
      title: "Lead", deliverable: goal, scope: [], interfaces: "遵循仓库约定与用户要求",
      dependencies: [], acceptance: team.validationCommand || "按目标给出实际验证",
    }, "@lead", null);
    this.db.transaction(() => {
      this.db.saveWorkspace({
        id: requestId, projectId, goal, securityMode: team.securityMode ?? "auto", status: "active", leadTaskId: lead.id,
        worktreePath: null, baseSha: null, targetBranch: null, requireReview: requireReview ?? false, initialRequireReview: requireReview ?? false,
        candidate: null, summary: null, mergeSha: null, createdAt: now, updatedAt: now,
      });
      this.db.saveTask(lead);
      this.db.addEntry({ taskId: lead.id, kind: "user", text: goal });
    });
    this.changed(requestId);
    this.schedule(requestId);
    return this.state(requestId);
  }

  send(input: RpcParams<"workspace/send">): WorkspaceEntry {
    return this.deliver(input.workspaceId, input.taskId, input.content, `user:${input.requestId}`, "user");
  }

  private deliver(workspaceId: string, taskId: string, text: string, requestId: string, kind: "user" | "lead"): WorkspaceEntry {
    const old = this.db.requested(taskId, requestId);
    if (old && old.text !== text) throw new Error("此消息请求 ID 已用于另一条消息");
    const task = this.getTask(workspaceId, taskId);
    if (old) return old;
    const workspace = this.getWorkspace(workspaceId);
    if (this.deletions.has(workspaceId) || MERGED_OR_CLOSED.has(workspace.status) || ["cancelled", "stopping"].includes(task.status) || this.merging.has(workspace.id)) {
      throw new Error("此任务会话已结束");
    }
    if (task.status === "succeeded" && task.member.capability === "write") {
      const dependent = this.db.tasks(workspaceId).find(item => (item.inputSha || this.jobs.has(item.id)) && item.brief.dependencies.includes(taskId) && !item.reviewOf);
      if (dependent) throw new Error(`「${dependent.brief.title}」已基于此提交执行，请交给 Lead 安排后续改动。`);
    }
    const reopensTask = ["waiting_user", "waiting_tasks", "succeeded"].includes(task.status);
    const invalidatesCandidate = reopensTask &&
      (workspace.status === "ready" || Boolean(task.parentId && task.member.capability === "write" && workspace.candidate));
    const entry = this.db.transaction(() => {
      const added = this.db.addEntry({ taskId, kind, text, requestId, delivery: "queued" });
      if (reopensTask) this.db.saveTask({ ...task, status: "queued", reason: null, finishedAt: null, report: null });
      if (invalidatesCandidate) {
        this.db.saveWorkspace({ ...workspace, status: "active", candidate: null, summary: null, updatedAt: Date.now() });
      }
      return added;
    });
    this.changed(workspaceId, invalidatesCandidate ? undefined : taskId);
    const job = this.jobs.get(taskId);
    if (job) this.runner.steer(task, job);
    this.schedule(workspaceId);
    return entry;
  }

  stop(workspaceId: string, taskId: string): { ok: boolean } {
    const task = this.getTask(workspaceId, taskId);
    const workspace = this.getWorkspace(workspaceId);
    if (MERGED_OR_CLOSED.has(workspace.status) || TERMINAL.has(task.status) || task.status === "stopping" || this.merging.has(workspaceId)) return { ok: false };
    const stop = (target: WorkspaceTask) => {
      const reason = "用户显式停止任务";
      const job = this.jobs.get(target.id);
      job?.abort.abort(new Error(reason));
      this.saveTask(target, { status: job ? "stopping" : "cancelled", reason, finishedAt: job ? null : Date.now() });
      this.addEntry(workspaceId, { taskId: target.id, kind: "system", text: reason });
      for (const entry of this.db.pending(target.id)) this.db.entryDelivery(entry, "failed", reason);
    };
    if (!task.parentId) {
      this.saveWorkspace(workspace, { status: "cancelled" });
      for (const target of this.db.tasks(workspaceId).filter(item => !TERMINAL.has(item.status))) stop(target);
    } else {
      stop(task);
      this.notifyLead(workspaceId, taskId);
    }
    this.schedule(workspaceId);
    return { ok: true };
  }

  resume(workspaceId: string, taskId: string): { ok: boolean } {
    const task = this.getTask(workspaceId, taskId);
    const workspace = this.getWorkspace(workspaceId);
    if (this.deletions.has(workspaceId) || MERGED_OR_CLOSED.has(workspace.status) || this.merging.has(workspaceId) || this.jobs.has(taskId) || !["interrupted", "failed", "blocked", "cancelled"].includes(task.status)) return { ok: false };
    if (task.withdrawn || task.status === "cancelled" && !task.parentId) return { ok: false };
    if (task.reason?.startsWith("用户设置的执行预算") && this.team(workspace.projectId).taskBudgetSeconds !== null &&
        task.activeMs >= this.team(workspace.projectId).taskBudgetSeconds! * 1000) {
      throw new Error("此任务已用完预算，请先调整项目团队的任务时长。");
    }
    this.saveTask(task, { status: "queued", finishedAt: null, reason: "用户继续执行，先核对已有上下文和回执。" });
    for (const dependent of this.db.tasks(workspaceId)) {
      if (dependent.status === "blocked" && dependent.brief.dependencies.includes(task.id)) {
        this.saveTask(dependent, { status: "queued", finishedAt: null, reason: null });
      }
    }
    this.saveWorkspace(workspace, {
      status: "active", ...(task.member.capability === "write" ? { candidate: null, summary: null } : {}),
    });
    this.schedule(workspaceId);
    return { ok: true };
  }

  private dispatch(lead: WorkspaceTask, command: Extract<WorkspaceAction, { action: "dispatch" }>): WorkspaceTask {
    const workspace = this.getWorkspace(lead.workspaceId);
    const key = `lead:${command.key}`;
    const old = this.db.dispatched(workspace.id, key);
    const brief = { ...command.task, scope: [...new Set(command.task.scope.map(scopePath))], dependencies: [...new Set(command.task.dependencies)] };
    if (old) {
      if (old.member.id !== command.memberId || JSON.stringify(old.brief) !== JSON.stringify(brief)) throw new Error("派发键已用于不同任务");
      return old;
    }
    if (MERGED_OR_CLOSED.has(workspace.status)) throw new Error("当前开发任务已结束");
    const member = this.team(workspace.projectId).members.find(item => item.id === command.memberId && item.role !== "lead");
    if (!member) throw new Error(`可调用团队中没有成员 ${command.memberId}`);
    const tasks = this.db.tasks(workspace.id).filter(task => task.parentId === lead.id);
    validateAssignment(tasks, brief, member);
    const task = newWorkspaceTask(workspace.id, member, brief, key, lead.id);
    recordDispatch(this.db, lead, workspace, task);
    this.changed(workspace.id);
    this.schedule(workspace.id);
    return task;
  }

  private schedule(workspaceId: string): void {
    if (this.closing || this.scheduled.has(workspaceId)) return;
    this.scheduled.add(workspaceId);
    queueMicrotask(() => {
      this.scheduled.delete(workspaceId);
      if (!this.closing && !this.deletions.has(workspaceId) && this.db.workspace(workspaceId)) this.pump(workspaceId);
    });
  }

  private scheduleProject(projectId: string): void {
    if (this.closing) return;
    for (const workspaceId of this.db.schedulable(projectId)) this.schedule(workspaceId);
  }

  private pump(workspaceId: string): void {
    const workspace = this.getWorkspace(workspaceId);
    if (MERGED_OR_CLOSED.has(workspace.status) || workspace.status === "ready") return;
    const tasks = this.db.tasks(workspaceId);
    const lead = tasks.find(task => task.id === workspace.leadTaskId)!;
    if (lead.status === "queued" && !this.jobs.has(lead.id)) this.launch(lead);
    if (!workspace.worktreePath) return;
    const active = [...this.jobs.values()].filter(job => job.projectId === workspace.projectId && job.worker).length;
    const available = this.team(workspace.projectId).concurrency - active;
    for (const { task, blockedBy } of scheduleWorkers(tasks, available, this.jobs)) {
      if (blockedBy) this.endTask(task, "blocked", `依赖「${blockedBy.brief.title}」状态为 ${blockedBy.status}，请恢复依赖后继续。`);
      else this.launch(task);
    }
  }

  private launch(task: WorkspaceTask): void {
    const startedAt = Date.now();
    const projectId = this.getWorkspace(task.workspaceId).projectId;
    const job: WorkspaceJob = {
      abort: new AbortController(), accepting: false, steering: Promise.resolve(),
      promise: Promise.resolve(), startedAt, accounting: true, projectId, worker: Boolean(task.parentId),
    };
    this.jobs.set(task.id, job);
    this.saveTask(task, { status: "running", startedAt: task.startedAt ?? startedAt, lastActivityAt: startedAt, activeSince: startedAt });
    job.promise = this.execute(task, job).catch(error => {
      const current = this.getTask(task.workspaceId, task.id);
      if (current.status === "cancelled") return;
      if (current.status === "stopping") {
        const uncertain = error instanceof UnconfirmedTurnError;
        const reason = uncertain ? errorText(error) : "用户已停止任务";
        this.saveTask(current, { status: uncertain ? "interrupted" : "cancelled", reason, finishedAt: Date.now() });
        this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: reason });
        if (task.parentId) this.notifyLead(task.workspaceId, task.id, reason);
        return;
      }
      const reason = errorText(job.abort.signal.aborted ? job.abort.signal.reason : error);
      this.endTask(current, this.closing || error instanceof UnconfirmedTurnError ? "interrupted" : "failed", reason);
    }).finally(async () => {
      const current = this.getTask(task.workspaceId, task.id);
      if (["succeeded", "cancelled"].includes(current.status)) await this.releaseReadOnlyTree(current);
      this.account(task, job);
      this.jobs.delete(task.id);
      this.scheduleProject(projectId);
    });
  }

  private async releaseReadOnlyTree(task: WorkspaceTask) {
    if (task.member.capability !== "read" || !task.worktreePath || !task.inputSha) return;
    try {
      const workspace = this.getWorkspace(task.workspaceId);
      await this.options.worktrees.retainWorkspaceCommits(this.project(workspace.projectId).repo_path, workspace.id, [task.inputSha]);
      await this.options.worktrees.cleanupReadOnlySnapshotAsync(join(this.artifacts(task), "tree"));
      this.saveTask(this.getTask(workspace.id, task.id), { worktreePath: null });
    } catch (error) {
      this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: `只读快照回收待重试：${errorText(error)}` });
    }
  }

  private account(task: WorkspaceTask, job: WorkspaceJob): void {
    if (!job.accounting) return;
    job.accounting = false;
    const current = this.getTask(task.workspaceId, task.id);
    this.saveTask(current, { activeMs: current.activeMs + Date.now() - job.startedAt, activeSince: null });
  }

  private endTask(task: WorkspaceTask, status: "failed" | "interrupted" | "blocked", reason: string): void {
    this.saveTask(task, { status, reason, finishedAt: Date.now() });
    this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: reason });
    if (this.db.pending(task.id).length) this.addEntry(task.workspaceId, {
      taskId: task.id, kind: "system", text: "尚未投递的消息已保留。继续任务时会尝试发送。",
    });
    if (!task.parentId) this.saveWorkspace(this.getWorkspace(task.workspaceId), { status: status === "interrupted" ? "interrupted" : "failed" });
    else this.notifyLead(task.workspaceId, task.id, reason);
  }

  private notifyLead(workspaceId: string, taskId: string, text?: string): void {
    const workspace = this.getWorkspace(workspaceId);
    const lead = this.getTask(workspace.id, workspace.leadTaskId);
    if (text) this.addEntry(workspaceId, { taskId: lead.id, kind: "report", relatedTaskId: taskId, text });
    if (this.db.task(taskId)?.reviewOf && workspace.candidate?.reviewTaskId !== taskId) return;
    if (lead.status === "waiting_tasks") this.saveTask(lead, { status: "queued", reason: null });
    this.schedule(workspaceId);
  }

  async recover(): Promise<void> {
    for (const workspace of this.db.recoverable()) {
      if (this.db.evaluations(workspace.id).some(row => row.status === "interrupted")) {
        try { await this.options.worktrees.releaseWorkspace(this.project(workspace.projectId).repo_path, workspace.id, [], "interrupted-evaluations"); }
        catch (error) { this.addEntry(workspace.id, { taskId: workspace.leadTaskId, kind: "system", text: `评测临时目录待回收：${errorText(error)}` }); }
      }
      if (workspace.deletionRequested || workspace.status === "merged" && workspace.candidate) {
        try {
          if (workspace.deletionRequested) await this.delete(workspace.id);
          else await this.merge(workspace.id, workspace.candidate!.sha);
        } catch (error) {
          this.addEntry(workspace.id, { taskId: workspace.leadTaskId, kind: "system", text: `资源回收待重试：${errorText(error)}` });
        }
      } else if (!MERGED_OR_CLOSED.has(workspace.status)) this.schedule(workspace.id);
    }
  }

  async close(): Promise<void> {
    this.meetingAbort.abort();
    this.closing = true;
    for (const job of this.jobs.values()) job.abort.abort(new Error(SHUTDOWN));
    this.checks.killActive();
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise).concat(
      [...this.meetingRounds.values()].map(round => round.done),
      [...this.merging.values()].map(job => job.then(() => {})),
      [...this.deletions.values()].map(job => job.then(() => {})),
    ));
    await this.evaluations.settle();
    await this.runner.close();
  }

  private async prepare(task: WorkspaceTask, signal: AbortSignal): Promise<WorkspaceTask> {
    if (task.worktreePath && task.inputSha && (task.parentId || task.member.capability === "write" ||
        task.worktreePath === join(this.artifacts(task), "tree"))) return task;
    let workspace = this.getWorkspace(task.workspaceId);
    const { worktrees } = this.options;
    if (!task.parentId) {
      const repo = this.project(workspace.projectId).repo_path;
      if (!workspace.baseSha) {
        const branch = await worktrees.getCurrentBranch(repo);
        const head = await worktrees.getHeadSha(repo);
        signal.throwIfAborted();
        workspace = this.saveWorkspace(this.getWorkspace(task.workspaceId), { baseSha: head, targetBranch: branch });
      }
      if (!workspace.worktreePath) {
        const path = await worktrees.provisionWorkspaceTree(repo, `workspace-${workspace.id}`, workspace.baseSha!);
        signal.throwIfAborted();
        workspace = this.saveWorkspace(this.getWorkspace(task.workspaceId), { worktreePath: path });
      }
      signal.throwIfAborted();
      const worktreePath = task.member.capability === "write" ? workspace.worktreePath :
        await worktrees.exportReadOnlySnapshotAsync(workspace.worktreePath!, workspace.baseSha!, join(this.artifacts(task), "tree"));
      signal.throwIfAborted();
      return this.saveTask(this.getTask(task.workspaceId, task.id), { worktreePath, inputSha: workspace.baseSha });
    }

    const tree = workspace.worktreePath!;
    const base = workspace.baseSha!;
    const dependencyShas = task.brief.dependencies.flatMap(id => {
      const dependency = this.getTask(workspace.id, id);
      const sha = dependency.commitSha ?? dependency.inputSha;
      return sha ? [sha] : [];
    });
    const inputSha = task.inputSha ?? task.reviewOf ?? await worktrees.combineCommits(tree, [base, ...dependencyShas]);
    signal.throwIfAborted();
    const worktreePath = task.member.capability === "write"
      ? await worktrees.writerWorktree(`workspace-${workspace.id}`, task.id, tree, inputSha)
      : await worktrees.exportReadOnlySnapshotAsync(tree, inputSha, join(this.artifacts(task), "tree"));
    signal.throwIfAborted();
    return this.saveTask(this.getTask(task.workspaceId, task.id), { inputSha, worktreePath });
  }

  private artifacts(task: WorkspaceTask): string {
    return join(this.options.dataDir, "workspace-artifacts", task.workspaceId, task.id);
  }

  private live(workspaceId: string) {
    const { workspace, tasks } = this.state(workspaceId);
    return {
      status: workspace.status, baseSha: workspace.baseSha, candidate: workspace.candidate,
      tasks: tasks.filter(task => task.parentId).map(task => ({
        id: task.id, title: task.brief.title, member: task.member.name, status: task.status,
        dependencies: task.brief.dependencies, commitSha: task.commitSha, inputSha: task.inputSha,
        reason: task.reason, report: task.report, reviewOf: task.reviewOf,
      })),
    };
  }

  private async execute(original: WorkspaceTask, job: WorkspaceJob): Promise<void> {
    const { signal } = job.abort;
    const team = this.team(this.getWorkspace(original.workspaceId).projectId);
    const reminder = original.reminded ? undefined : setTimeout(() => {
      if (!job.accounting) return;
      const task = this.getTask(original.workspaceId, original.id);
      this.saveTask(task, { reminded: true });
      this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: "执行已达到项目提醒时长，会话仍在等待进展。" });
    }, Math.max(1, team.reminderSeconds * 1000 - original.activeMs));
    reminder?.unref();
    const budget = team.taskBudgetSeconds === null ? undefined : setTimeout(
      () => { if (job.accounting) job.abort.abort(new Error(`用户设置的执行预算已耗尽（${team.taskBudgetSeconds} 秒）`)); },
      Math.max(1, team.taskBudgetSeconds * 1000 - original.activeMs),
    );
    budget?.unref();
    try {
      const task = await this.prepare(original, signal);
      signal.throwIfAborted();
      await this.executeTurn(task, job, team);
    } finally {
      clearTimeout(reminder);
      clearTimeout(budget);
    }
  }

  private cancelChild(lead: WorkspaceTask, taskId: string) {
    const task = this.getTask(lead.workspaceId, taskId);
    if (task.parentId !== lead.id) throw new Error("只能撤回本 Lead 派发的子任务");
    if (task.withdrawn) return { taskId, status: task.status };
    if (task.reviewOf) throw new Error("候选审查由集成流程管理");
    if (this.db.tasks(lead.workspaceId).some(other => !other.withdrawn && other.brief.dependencies.includes(taskId))) {
      throw new Error("请先撤回依赖该任务的子任务");
    }
    if (task.status === "interrupted") throw new Error("会话执行状态尚未确认，请先恢复任务");
    if (!TERMINAL.has(task.status) && task.status !== "stopping") this.stop(lead.workspaceId, taskId);
    const current = this.getTask(lead.workspaceId, taskId);
    const status = this.jobs.has(taskId) ? "stopping" : "cancelled";
    this.saveTask(current, { withdrawn: true, status, reason: "Lead 已撤回此任务" });
    this.addEntry(lead.workspaceId, { taskId, kind: "system", text: "Lead 已撤回此任务。交付时忽略该任务的改动。" });
    return { taskId, status };
  }

  async evalImage(workspaceId: string, evalId: string, index: number) {
    const result = this.db.evaluations(workspaceId).find(row => row.id === evalId);
    if (!result) throw new Error("没有此评测记录");
    return { dataUrl: "data:image/png;base64," + (await this.evaluations.image(result, index)).toString("base64") };
  }

  private async runEval(lead: WorkspaceTask, job: WorkspaceJob) {
    const workspace = this.getWorkspace(lead.workspaceId);
    const team = this.team(workspace.projectId);
    if (!team.evaluation) throw new Error("请先配置项目评测命令");
    if (!workspace.candidate) throw new Error("请先集成要评测的候选提交");
    const row = await this.evaluations.run(workspace.id, workspace.candidate.sha, team.evaluation,
      this.project(workspace.projectId).repo_path, team.validationTimeoutSeconds, job.abort.signal);
    this.addEntry(workspace.id, { taskId: lead.id, kind: "validation", text: `评测 ${row.sha} · ${row.status}\n${row.error ?? JSON.stringify(row.metrics)}` });
    return { id: row.id, status: row.status, sha: row.sha, metrics: row.metrics, error: row.error };
  }

  private nativeControl(task: WorkspaceTask, args: unknown, turnId: string): unknown {
    const job = this.jobs.get(task.id);
    if (!job?.accepting || job.abort.signal.aborted || (turnId && job.turnId && job.turnId !== turnId)) {
      throw new Error("当前轮次无法执行此工具");
    }
    const command = WorkspaceActionSchema.parse(args);
    if (command.action === "run_eval") return this.runEval(task, job);
    if (command.action === "cancel_task") return this.cancelChild(task, command.taskId);
    if (command.action === "status") return this.live(task.workspaceId);
    if (command.action === "dispatch") {
      const result = this.dispatch(task, command);
      return { taskId: result.id, status: result.status, member: result.member.name };
    }
    if (command.action === "message") {
      const result = this.deliver(task.workspaceId, command.taskId, command.content, `lead:${command.key}`, "lead");
      return { taskId: result.taskId, delivery: result.delivery };
    }
    throw new Error("此工具支持 status、dispatch、message、cancel_task 和 run_eval。其他动作请在回合结束时提交。");
  }

  private async openSession(task: WorkspaceTask, job: WorkspaceJob): Promise<WorkspaceTask> {
    const readOnly = task.member.capability === "read";
    const strict = this.getWorkspace(task.workspaceId).securityMode === "strict";
    if (strict && !readOnly && !["codex", "agy"].includes(task.member.runtime)) {
      throw new Error("此工作台要求工具审批，请选择 Codex 或 AGY 写成员");
    }
    if ((strict || readOnly) && task.member.runtime === "agy" && !this.options.readOnlyAgy) throw new Error("未配置沙箱 AGY 运行时");
    const geminiArchitect = task.member.role === "architect" && task.member.runtime === "cli:gemini";
    const adapter = (strict || readOnly) && task.member.runtime === "agy" && this.options.readOnlyAgy
      ? this.options.readOnlyAgy : task.parentId && !geminiArchitect ? this.options.registry.get(task.member.runtime) :
        this.options.registry.workspaceLead(task.member.runtime, readOnly);
    const tools = !task.parentId && (task.member.runtime === "codex" || adapter.supportsWorkspaceMcp)
      ? workspaceTools(async (_name, args, _callId, turnId) => this.nativeControl(task, args, turnId))
      : undefined;
    const settings: SessionCreateOpts = {
      cwd: task.member.role === "reviewer" ? this.artifacts(task) : task.worktreePath!, model: task.member.model || undefined, effort: task.member.effort || undefined,
      sandboxMode: readOnly ? "read-only" : "workspace-write", approvalPolicy: strict && !readOnly ? "untrusted" : "never", mode: readOnly ? "plan" : strict ? undefined : "accept-edits",
      tools,
    };
    const sessionId = await this.runner.open(task, job, adapter, settings);
    const effective = adapter.getSessionModel?.(sessionId);
    const updated = this.saveTask(this.getTask(task.workspaceId, task.id), {
      sessionId, turnId: null,
      effectiveModel: effective?.model ?? task.effectiveModel ?? (task.member.model || null),
      effectiveEffort: effective?.effort ?? task.effectiveEffort ?? (task.member.effort || null),
    });
    job.abort.signal.throwIfAborted();
    return updated;
  }

  private async executeTurn(prepared: WorkspaceTask, job: WorkspaceJob, team: WorkspaceTeam): Promise<void> {
    const review = await prepareReviewEvidence(prepared, this.getWorkspace(prepared.workspaceId), this.artifacts(prepared), this.options.worktrees);
    const task = await this.openSession(prepared, job);
    const { signal } = job.abort;
    const workspace = this.getWorkspace(task.workspaceId);
    const isLead = task.parentId === null;
    const before = fingerprint(this.db.tasks(workspace.id).filter(item => item.parentId));
    signal.throwIfAborted();
    const initial = isLead ? leadPrompt({
      goal: workspace.goal, instructions: task.member.instructions, team, live: this.live(workspace.id),
      nativeTools: task.member.runtime === "codex" || job.adapter?.supportsWorkspaceMcp === true, requireReview: workspace.requireReview,
    }) : workerPrompt(task, [
      `基准提交 ${task.inputSha}\n${review}`,
      JSON.stringify(task.brief.dependencies.map(id => {
        const prerequisite = this.getTask(workspace.id, id);
        return { id, commitSha: prerequisite.commitSha, report: prerequisite.report };
      })),
    ].join("\n"));
    const profile = await readRepoProfile(task.worktreePath!);
    const projectContext = [
      profile.files.length && `仓库配置文件：${profile.files.join("、")}`,
      profile.instructions,
      team.sharedInstructions && `项目共享约束\n${team.sharedInstructions}`,
    ].filter(Boolean).join("\n\n");
    const queued = this.db.pending(task.id);
    const followUp = [
      !isLead && prepared.sessionId ? "继续原任务，请结合此前上下文。" : "",
      task.reason ?? "",
      job.rebuiltContext ? `恢复的近期记录\n${job.rebuiltContext}` : "",
      ...queued.map(entry => `${entry.kind === "user" ? "用户" : "Lead"}追加要求（消息 ${entry.seq}）\n${entry.text}`),
    ].filter(Boolean).join("\n\n");
    const feedback = isLead || task.member.role === "architect" ? await this.evaluations.feedback(workspace.id) : { text: "", images: [] };
    const prompt = [initial, projectContext, feedback.text && "项目评测反馈\n" + feedback.text, followUp].filter(Boolean).join("\n\n");
    const reply = await this.runner.run(task, job, queued, prompt, workspace.securityMode === "strict", feedback.images);
    const action = parseWorkspaceAction(reply.finalText);
    if (this.db.pending(task.id).length) {
      this.saveTask(this.getTask(workspace.id, task.id), { status: "queued", reason: "处理原会话中待投递的追加要求，再更新任务回报。" });
      if (!isLead) return;
      // Apply durable model actions before sending the next user message. Finalization waits for that message.
      if (!action || !["dispatch", "message"].includes(action.action)) return;
    }
    const current = this.getTask(workspace.id, task.id);
    if (!action) {
      this.retryAction(current, MALFORMED);
    } else if (action.action === "ask") {
      this.saveTask(current, { status: "waiting_user", reason: action.question });
      this.addEntry(workspace.id, { taskId: task.id, kind: "question", text: action.question });
      if (!isLead) this.notifyLead(workspace.id, task.id, `等待用户答复：${action.question}`);
    } else if (isLead) {
      await this.applyLeadAction(current, action, before, job);
    } else if (action.action === "report") {
      await this.finishWorker(current, action.report, signal);
    } else {
      this.retryAction(current, "子代理仅可提交回报或向用户提问。");
    }
  }

  private retryAction(task: WorkspaceTask, reason: string): void {
    if (task.reason === reason) {
      this.endTask(task, "failed", reason);
      return;
    }
    this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: reason });
    this.saveTask(task, { status: "queued", reason });
  }

  private async finishWorker(task: WorkspaceTask, report: NonNullable<WorkspaceTask["report"]>, signal: AbortSignal): Promise<void> {
    if (task.member.role === "reviewer" && !report.verdict) {
      this.retryAction(task, "审查回报需要提供 approve 或 reject。");
      return;
    }
    let commitSha: string | null = null;
    if (task.member.capability === "write") {
      try {
        commitSha = await this.commit(task, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof WorkspaceScopeError)) throw error;
        const reason = `${error.message}。请保留范围内改动，将越界文件恢复到输入提交的状态，再提交回报。需要保留这些文件时请向用户提问。`;
        const repeated = task.reason === reason;
        this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: reason });
        this.saveTask(this.getTask(task.workspaceId, task.id), { status: repeated ? "waiting_user" : "queued", reason });
        if (repeated) this.notifyLead(task.workspaceId, task.id, reason);
        return;
      }
    }
    signal.throwIfAborted();
    const current = this.getTask(task.workspaceId, task.id);
    if (this.db.pending(task.id).length) {
      this.saveTask(current, { commitSha, status: "queued", reason: "处理原会话中待投递的追加要求，再更新任务回报。" });
      return;
    }
    this.db.transaction(() => {
      this.db.saveTask({ ...current, commitSha, report, status: "succeeded", reason: null, finishedAt: Date.now() });
      this.db.addEntry({ taskId: task.id, kind: "report", text: this.renderReport(report, commitSha) });
    });
    this.changed(task.workspaceId, task.id);
    this.notifyLead(task.workspaceId, task.id, `${task.brief.title}\n${this.renderReport(report, commitSha)}`);
  }

  private renderReport(report: NonNullable<WorkspaceTask["report"]>, commitSha: string | null): string {
    return [report.summary, commitSha ? `提交 ${commitSha}` : "", report.verdict ? `审查 ${report.verdict}` : "",
      report.verification, report.artifacts, report.remaining].filter(Boolean).join("\n");
  }

  private async commit(task: WorkspaceTask, signal: AbortSignal): Promise<string> {
    if (task.member.capability === "read") return task.inputSha!;
    return (await this.options.worktrees.commitWorkspaceChanges({
      worktreePath: task.worktreePath!, baseSha: task.inputSha!, scope: task.parentId ? task.brief.scope : undefined,
      message: `SimFlow: ${task.brief.title}`, signal,
    })).commitSha;
  }

  private async applyLeadAction(task: WorkspaceTask, action: WorkspaceAction, before: string, job: WorkspaceJob): Promise<void> {
    try {
      switch (action.action) {
        case "run_eval":
          await this.runEval(task, job);
          job.abort.signal.throwIfAborted();
          this.saveTask(this.getTask(task.workspaceId, task.id), { status: "queued", reason: "评测回执已就绪。" });
          break;
        case "cancel_task":
          this.cancelChild(task, action.taskId);
          this.saveTask(this.getTask(task.workspaceId, task.id), { status: "queued", reason: `已撤回子任务 ${action.taskId}` });
          break;
        case "status":
          this.retryAction(task, "已刷新后端状态，请选择下一项操作。");
          break;
        case "dispatch": {
          const worker = this.dispatch(task, action);
          this.saveTask(task, { status: "queued", reason: `派发回执：${worker.brief.title}，任务 ID ${worker.id}。` });
          break;
        }
        case "message": {
          const entry = this.deliver(task.workspaceId, action.taskId, action.content, `lead:${action.key}`, "lead");
          this.saveTask(this.getTask(task.workspaceId, task.id), { status: "queued", reason: `追加消息回执：${entry.delivery}。` });
          break;
        }
        case "wait": {
          const tasks = this.db.tasks(task.workspaceId).filter(item => item.parentId);
          if (fingerprint(tasks) !== before) {
            this.saveTask(task, { status: "queued", reason: "子任务状态已更新。" });
          } else if (tasks.some(item => !TERMINAL.has(item.status))) {
            this.saveTask(task, { status: "waiting_tasks", reason: "等待子任务、审查或用户答复" });
          } else {
            this.retryAction(task, "目前没有可等待的子任务，请集成候选、完成目标或向用户提问。");
          }
          break;
        }
        case "integrate":
          this.account(task, job);
          await this.integrate(this.getTask(task.workspaceId, task.id), action.reviewerId, job);
          break;
        case "finish":
          await this.finishLead(task, action.summary, job.abort.signal);
          break;
        default:
          this.retryAction(task, "Lead 请使用 integrate、wait、ask 或 finish 完成本轮。");
      }
    } catch (error) {
      job.abort.signal.throwIfAborted();
      this.retryAction(this.getTask(task.workspaceId, task.id), errorText(error));
    }
  }

  private workerCommits(tasks: WorkspaceTask[]): Record<string, string> {
    return Object.fromEntries(tasks.flatMap(task => task.commitSha ? [[task.id, task.commitSha]] : []));
  }

  private candidateMatchesWorkers(workspaceId: string, candidate: WorkspaceCandidate): boolean {
    const workers = this.db.tasks(workspaceId).filter(task => task.parentId && !task.withdrawn && task.member.capability === "write");
    return workers.every(task => task.status === "succeeded") &&
      JSON.stringify(this.workerCommits(workers)) === JSON.stringify(candidate.workerCommits);
  }

  private async integrate(lead: WorkspaceTask, reviewerId: string | undefined, job: WorkspaceJob): Promise<void> {
    try {
      await this.buildCandidate(lead, reviewerId, job);
      const current = this.getWorkspace(lead.workspaceId).candidate;
      for (const review of this.db.tasks(lead.workspaceId)) {
        if (!review.reviewOf || review.id === current?.reviewTaskId || review.status === "interrupted") continue;
        if (!TERMINAL.has(review.status) && review.status !== "stopping") this.stop(lead.workspaceId, review.id);
        if (!this.jobs.has(review.id)) await this.releaseReadOnlyTree(this.getTask(lead.workspaceId, review.id));
      }
    } finally {
      const workspace = this.getWorkspace(lead.workspaceId);
      try {
        await this.options.worktrees.releaseWorkspace(this.project(workspace.projectId).repo_path, workspace.id, [],
          { keepCandidate: workspace.candidate?.worktreePath ?? null });
      } catch (error) {
        this.addEntry(workspace.id, { taskId: lead.id, kind: "system", text: `旧候选回收待重试：${errorText(error)}` });
      }
    }
  }

  private async buildCandidate(lead: WorkspaceTask, reviewerId: string | undefined, job: WorkspaceJob): Promise<void> {
    const workspace = this.getWorkspace(lead.workspaceId);
    const team = this.team(workspace.projectId);
    const reviewers = team.members.filter(member => member.role === "reviewer");
    const requireReview = workspace.requireReview || Boolean(reviewerId);
    const reviewer = reviewerId ? reviewers.find(item => item.id === reviewerId) : requireReview ? reviewers[0] : undefined;
    if (requireReview && !reviewer) throw new Error("当前团队缺少指定的审查员");

    const workers = this.db.tasks(workspace.id).filter(task => task.parentId && !task.withdrawn && task.member.capability === "write");
    const unfinished = workers.find(task => task.status !== "succeeded");
    const workerCommits = this.workerCommits(workers);
    if (unfinished) throw new Error(`「${unfinished.brief.title}」尚未交付，状态 ${unfinished.status}`);
    const { worktrees } = this.options;
    const { signal } = job.abort;
    const leadSha = await this.commit(lead, signal);
    this.saveTask(this.getTask(workspace.id, lead.id), { status: "validating", commitSha: leadSha, reason: null });
    let candidate: WorkspaceCandidate;
    try {
      candidate = await createCandidate(workspace, leadSha, workerCommits, team.validationCommand, requireReview, worktrees, signal);
      if (!this.candidateMatchesWorkers(workspace.id, candidate)) throw new Error("集成期间有开发任务重新交付，请重新集成。");
      this.saveWorkspace(this.getWorkspace(workspace.id), { candidate, status: "active", requireReview, summary: null });
    } catch (error) {
      signal.throwIfAborted();
      const reason = `候选集成失败：${errorText(error)}`;
      this.saveWorkspace(this.getWorkspace(workspace.id), { candidate: null, summary: reason, requireReview });
      throw new Error(reason);
    }

    candidate = await validateCandidate(candidate, team, this.artifacts(lead), this.checks, worktrees, signal);

    signal.throwIfAborted();
    const current = this.getWorkspace(workspace.id);
    if (current.candidate?.worktreePath !== candidate.worktreePath ||
        !this.candidateMatchesWorkers(current.id, candidate)) {
      if (current.candidate?.worktreePath === candidate.worktreePath) this.saveWorkspace(current, { candidate: null });
      throw new Error("验证期间有开发任务重新打开，请在提交更新后重新集成。");
    }
    if (reviewer && candidate.validation !== "failed") {
      const reviewTask = newWorkspaceTask(workspace.id, reviewer, {
        title: "候选合入前审查", deliverable: `独立审查候选 ${candidate.sha}，报告问题、影响与合入结论。`,
        scope: [], interfaces: "只读检查候选完整 diff、当前版本和统一验证结果。保持目标分支现状。",
        dependencies: workers.filter(task => task.member.capability === "write").map(task => task.id),
        acceptance: "明确并举证 approve 或 reject。",
      }, `@review:${randomUUID()}`, lead.id, candidate.sha);
      candidate = { ...candidate, reviewTaskId: reviewTask.id };
      this.db.transaction(() => {
        recordDispatch(this.db, lead, current, reviewTask);
        this.db.saveWorkspace({ ...current, candidate, updatedAt: Date.now() });
      });
    } else {
      this.saveWorkspace(current, { candidate });
    }
    this.addEntry(workspace.id, { taskId: lead.id, kind: "validation", text: [
      `候选 ${candidate.sha}`, candidate.validationSummary, candidate.error && candidate.error !== candidate.validationSummary ? candidate.error : null,
      candidate.validationLog && `日志 ${candidate.validationLog}`,
    ].filter(Boolean).join("\n") });
    const awaitingReview = candidate.reviewTaskId !== null && !this.db.pending(lead.id).length;
    this.saveTask(this.getTask(workspace.id, lead.id), {
      status: awaitingReview ? "waiting_tasks" : "queued",
      reason: awaitingReview ? "等待候选审查结果" : candidate.error ?? "候选集成和验证已有回执。",
    });
    this.schedule(workspace.id);
  }

  private async finishLead(task: WorkspaceTask, summary: string, signal: AbortSignal): Promise<void> {
    const leadSha = await this.commit(task, signal);
    signal.throwIfAborted();
    const workspace = this.getWorkspace(task.workspaceId);
    const team = this.team(workspace.projectId);
    const workerTasks = this.db.tasks(workspace.id).filter(item => item.parentId);
    if (workerTasks.some(item => !TERMINAL.has(item.status))) throw new Error("仍有子任务在执行或等待，请先处理这些任务。");
    if (workerTasks.some(item => !item.withdrawn && item.member.capability === "write" && item.status !== "succeeded")) {
      throw new Error("仍有写任务尚未交付，请先处理失败或阻塞的写任务。");
    }
    const hasChanges = [leadSha, ...workerTasks.filter(item => !item.withdrawn).map(item => item.commitSha)]
      .some(sha => sha && sha !== workspace.baseSha);
    const candidate = workspace.candidate;
    if (hasChanges || workspace.requireReview || team.validationCommand) {
      if (!candidate || candidate.leadSha !== leadSha || candidate.validationCommand !== team.validationCommand ||
          !["passed", "skipped"].includes(candidate.validation) || !this.candidateMatchesWorkers(workspace.id, candidate)) {
        if (candidate && (candidate.leadSha !== leadSha || !this.candidateMatchesWorkers(workspace.id, candidate))) this.saveWorkspace(workspace, { candidate: null });
        throw new Error("请先集成并验证当前提交的候选版本。");
      }
      if (candidate.reviewRequired) {
        const review = candidate.reviewTaskId ? this.db.task(candidate.reviewTaskId) : undefined;
        if (review?.reviewOf !== candidate.sha || review.status !== "succeeded" || review.report?.verdict !== "approve") {
          throw new Error("当前候选还没有通过合入前审查。请核对审查回报并处理问题。");
        }
      }
    }
    if (this.db.pending(task.id).length) {
      this.saveTask(this.getTask(workspace.id, task.id), { status: "queued", reason: "处理原会话中待投递的追加要求。" });
      return;
    }
    this.db.transaction(() => {
      this.db.saveTask({ ...this.getTask(workspace.id, task.id), status: "succeeded", commitSha: leadSha, reason: null,
        report: { summary, verification: candidate?.validationSummary ?? "", artifacts: candidate?.validationLog ?? "", remaining: "" },
        finishedAt: Date.now() });
      this.db.saveWorkspace({ ...workspace, status: hasChanges && candidate ? "ready" : "finished", summary, updatedAt: Date.now() });
      this.db.addEntry({ taskId: task.id, kind: "report", text: summary });
    });
    this.changed(workspace.id);
    if (hasChanges && candidate) this.options.broadcast({ type: "workspace_attention", workspaceId: workspace.id,
      title: "开发任务候选已就绪", body: workspace.goal.split("\n")[0] });
  }

  async exportBranch(workspaceId: string, expectedCandidateSha: string, branch: string) {
    const workspace = this.getWorkspace(workspaceId);
    if (!["ready", "merged"].includes(workspace.status) || workspace.candidate?.sha !== expectedCandidateSha) {
      throw new Error("候选尚未就绪或已变化，请刷新后导出");
    }
    if (branch === workspace.targetBranch) throw new Error("请选择独立于目标分支的名称");
    return this.options.worktrees.exportBranch(this.project(workspace.projectId).repo_path, branch, expectedCandidateSha);
  }

  async diff(workspaceId: string, expectedSha: string, taskId?: string, filePath?: string) {
    const workspace = this.getWorkspace(workspaceId);
    const task = taskId ? this.getTask(workspaceId, taskId) : undefined;
    const fromSha = task ? task.inputSha : workspace.baseSha;
    const toSha = task ? task.commitSha : workspace.candidate?.sha;
    if (task && (!task.parentId || task.member.capability !== "write")) throw new Error("请选择已交付的写子任务");
    if (!fromSha || toSha !== expectedSha) throw new Error("提交已变化，请刷新后查看改动");
    return this.options.worktrees.getStructuredDiff({
      worktreePath: this.project(workspace.projectId).repo_path, fromSha, toSha, filePath, includeAllFiles: true,
    });
  }

  async previewMerge(workspaceId: string, expectedCandidateSha: string) {
    const workspace = this.getWorkspace(workspaceId);
    if (workspace.status !== "ready" || workspace.candidate?.sha !== expectedCandidateSha) throw new Error("候选已变化，请刷新");
    return this.options.worktrees.previewMerge({ repoPath: this.project(workspace.projectId).repo_path, targetSha: expectedCandidateSha });
  }

  delete(workspaceId: string, confirmedStoppedTasks: string[] = []): Promise<{ ok: boolean }> {
    const existing = this.deletions.get(workspaceId);
    if (existing) return existing;
    const work = Promise.resolve().then(async () => {
      await this.merging.get(workspaceId)?.catch(() => {});
      const workspace = this.db.workspace(workspaceId);
      if (!workspace) return { ok: true };
      this.saveWorkspace(workspace, { status: "cancelled", deletionRequested: true });
      const tasks = this.db.tasks(workspaceId);
      for (const task of tasks) {
        const job = this.jobs.get(task.id);
        if (!job) continue;
        this.saveTask(task, { status: "stopping", reason: "删除工作台，等待会话停止" });
        job.abort.abort(new Error("删除工作台"));
      }
      await Promise.all(tasks.flatMap(task => this.jobs.get(task.id)?.promise ?? []));
      await this.evaluations.pending(workspaceId);
      const uncertain = this.db.tasks(workspaceId).filter(task => task.status === "interrupted" && task.reason !== SHUTDOWN);
      if (uncertain.some(task => !confirmedStoppedTasks.includes(task.id))) {
        throw new Error("执行会话的退出尚未确认，请先在运行时确认已停止：" + uncertain.map(task => task.brief.title).join("、"));
      }
      const { worktrees } = this.options;
      await worktrees.releaseWorkspace(this.project(workspace.projectId).repo_path, workspaceId, [], "delete");
      await worktrees.cleanupReadOnlySnapshotAsync(join(this.options.dataDir, "workspace-artifacts", workspaceId));
      this.db.delete(workspaceId);
      for (const task of tasks) this.runner.forget(task.id);
      this.options.broadcast({ type: "workspace_changed", projectId: workspace.projectId, workspaceId });
      return { ok: true };
    }).finally(() => this.deletions.delete(workspaceId));
    this.deletions.set(workspaceId, work);
    return work;
  }

  private async releaseMergedWorkspace(workspace: Workspace): Promise<Workspace> {
    if (!workspace.worktreePath) return workspace;
    const tasks = this.db.tasks(workspace.id);
    await Promise.all(tasks.flatMap(task => this.jobs.get(task.id)?.promise ?? []));
    const commits = [workspace.baseSha, workspace.candidate?.sha, ...tasks.flatMap(task => [task.inputSha, task.commitSha])]
      .filter((sha): sha is string => Boolean(sha));
    const { worktrees } = this.options;
    await worktrees.releaseWorkspace(this.project(workspace.projectId).repo_path, workspace.id, commits);
    for (const task of tasks.filter(task => task.member.capability === "read")) {
      await worktrees.cleanupReadOnlySnapshotAsync(join(this.artifacts(task), "tree"));
    }
    return this.db.transaction(() => {
      for (const task of this.db.tasks(workspace.id)) this.db.saveTask({ ...task, worktreePath: null });
      return this.saveWorkspace(workspace, { worktreePath: null, candidate: workspace.candidate && { ...workspace.candidate, worktreePath: null } });
    });
  }

  merge(workspaceId: string, expectedCandidateSha: string, confirmation?: { targetHeadSha: string; mode: "ff" | "three-way" }): Promise<Workspace> {
    const workspace = this.getWorkspace(workspaceId);
    if (this.deletions.has(workspaceId)) return Promise.reject(new Error("正在删除工作台"));
    if (workspace.candidate?.sha !== expectedCandidateSha) return Promise.reject(new Error("候选已变化，请先检查当前候选。"));
    const existing = this.merging.get(workspaceId);
    if (existing) return existing;
    if (!["merged", "ready"].includes(workspace.status) || !workspace.targetBranch || !workspace.baseSha) return Promise.reject(new Error("当前候选无法合入目标分支"));
    const repo = this.project(workspace.projectId).repo_path;
    const worktrees = this.options.worktrees;
    const work = (async () => {
      if (workspace.status === "merged") return workspace;
      const mergeSha = await mergeCandidate(workspace, expectedCandidateSha, repo, worktrees, confirmation);
      return this.saveWorkspace(workspace, { status: "merged", mergeSha });
    })().then(async merged => {
      try { return await this.releaseMergedWorkspace(merged); }
      catch (error) {
        this.addEntry(workspaceId, { taskId: workspace.leadTaskId, kind: "system", text: `已合入，资源回收待重试：${errorText(error)}` });
        return merged;
      }
    }).catch(error => {
      this.addEntry(workspaceId, { taskId: workspace.leadTaskId, kind: "system", text: `合入失败：${errorText(error)}` });
      throw error;
    }).finally(() => this.merging.delete(workspaceId));
    this.merging.set(workspaceId, work);
    return work;
  }
}
