import { join } from "node:path";
import { ShellCheckRunner, type AgentRuntimeAdapter } from "@simflow/adapters";
import type { ProjectRow, SimFlowStore } from "@simflow/db";
import type { Workspace, WorkspaceTask, WorkspaceTeam, WorkspaceEntry, RpcParams, WorkspaceAction } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";
import type { AgentRegistry } from "./agent-registry.js";
import { WorkspaceEvaluations } from "./workspace-evaluation.js";
import { WorkspaceRunner, type WorkspaceJob } from "./workspace-runner.js";
import { defaultWorkspaceTeam } from "./workspace-prompts.js";
import { UnconfirmedTurnError } from "./agent-turn.js";
import { newWorkspaceTask, recordDispatch, scheduleWorkers, scopePath, TERMINAL, validateAssignment } from "./workspace-scheduler.js";

export const MERGED_OR_CLOSED = new Set<Workspace["status"]>(["merged", "cancelled", "finished"]);
export const SHUTDOWN = "后台已退出，执行停止位置待确认。";

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export interface WorkspaceServiceOptions {
  store: SimFlowStore;
  worktrees: WorktreeManager;
  registry: AgentRegistry;
  readOnlyAgy?: AgentRuntimeAdapter;
  dataDir: string;
  broadcast: (event: Record<string, unknown>) => void;
}

export abstract class WorkspaceCoordinator {
  protected abstract executeTurn(task: WorkspaceTask, job: WorkspaceJob, team: WorkspaceTeam): Promise<void>;
  protected readonly jobs = new Map<string, WorkspaceJob>();
  protected readonly deletions = new Map<string, Promise<{ ok: boolean }>>();
  protected readonly scheduled = new Set<string>();
  protected readonly merging = new Map<string, Promise<Workspace>>();
  protected readonly checks = new ShellCheckRunner();
  protected readonly evaluations: WorkspaceEvaluations;
  protected readonly runner: WorkspaceRunner;
  protected closing = false;

  constructor(protected readonly options: WorkspaceServiceOptions) {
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

  protected get db(): SimFlowStore["workspace"] { return this.options.store.workspace; }

  protected project(id: string): ProjectRow {
    const project = this.options.store.getProject(id);
    if (!project) throw new Error("找不到该项目");
    return project;
  }

  protected getWorkspace(id: string): Workspace {
    const workspace = this.db.workspace(id);
    if (!workspace) throw new Error("找不到该开发任务");
    return workspace;
  }

  protected getTask(id: string, taskId: string): WorkspaceTask {
    const task = this.db.task(taskId);
    if (!task || task.workspaceId !== id) throw new Error("找不到该执行会话");
    return task;
  }

  protected changed(workspaceId: string, taskId?: string): void {
    const projectId = taskId ? undefined : this.db.workspace(workspaceId)?.projectId;
    this.options.broadcast({ type: "workspace_changed", workspaceId, taskId, projectId });
  }

  protected saveWorkspace(workspace: Workspace, patch: Partial<Workspace>): Workspace {
    const result = this.db.saveWorkspace({ ...workspace, ...patch, updatedAt: Date.now() });
    this.changed(result.id);
    return result;
  }

  protected saveTask(task: WorkspaceTask, patch: Partial<WorkspaceTask>): WorkspaceTask {
    const result = this.db.saveTask({ ...task, ...patch });
    this.changed(task.workspaceId, task.id);
    if (task.status !== result.status && (result.status === "waiting_user" || result.status === "failed")) {
      this.options.broadcast({ type: "workspace_attention", workspaceId: task.workspaceId, taskId: task.id,
        title: result.status === "waiting_user" ? "开发任务等待答复" : "开发任务执行失败", body: task.brief.title });
    }
    return result;
  }

  protected addEntry(workspaceId: string, entry: Parameters<typeof this.db.addEntry>[0]): WorkspaceEntry {
    const result = this.db.addEntry(entry);
    this.changed(workspaceId, entry.taskId);
    return result;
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

  approve({ workspaceId, taskId, approvalId, allow, remember, instruction }: RpcParams<"workspace/approve">) {
    return this.runner.approve(workspaceId, taskId, approvalId, allow, remember, instruction);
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

  protected deliver(workspaceId: string, taskId: string, text: string, requestId: string, kind: "user" | "lead"): WorkspaceEntry {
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

  protected dispatch(lead: WorkspaceTask, command: Extract<WorkspaceAction, { action: "dispatch" }>): WorkspaceTask {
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

  protected schedule(workspaceId: string): void {
    if (this.closing || this.scheduled.has(workspaceId)) return;
    this.scheduled.add(workspaceId);
    queueMicrotask(() => {
      this.scheduled.delete(workspaceId);
      if (!this.closing && !this.deletions.has(workspaceId) && this.db.workspace(workspaceId)) this.pump(workspaceId);
    });
  }

  protected scheduleProject(projectId: string): void {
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

  protected async releaseReadOnlyTree(task: WorkspaceTask) {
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

  protected account(task: WorkspaceTask, job: WorkspaceJob): void {
    if (!job.accounting) return;
    job.accounting = false;
    const current = this.getTask(task.workspaceId, task.id);
    this.saveTask(current, { activeMs: current.activeMs + Date.now() - job.startedAt, activeSince: null });
  }

  protected endTask(task: WorkspaceTask, status: "failed" | "interrupted" | "blocked", reason: string): void {
    this.saveTask(task, { status, reason, finishedAt: Date.now() });
    this.addEntry(task.workspaceId, { taskId: task.id, kind: "system", text: reason });
    if (this.db.pending(task.id).length) this.addEntry(task.workspaceId, {
      taskId: task.id, kind: "system", text: "尚未投递的消息已保留。继续任务时会尝试发送。",
    });
    if (!task.parentId) this.saveWorkspace(this.getWorkspace(task.workspaceId), { status: status === "interrupted" ? "interrupted" : "failed" });
    else this.notifyLead(task.workspaceId, task.id, reason);
  }

  protected notifyLead(workspaceId: string, taskId: string, text?: string): void {
    const workspace = this.getWorkspace(workspaceId);
    const lead = this.getTask(workspace.id, workspace.leadTaskId);
    if (text) this.addEntry(workspaceId, { taskId: lead.id, kind: "report", relatedTaskId: taskId, text });
    if (this.db.task(taskId)?.reviewOf && workspace.candidate?.reviewTaskId !== taskId) return;
    if (lead.status === "waiting_tasks") this.saveTask(lead, { status: "queued", reason: null });
    this.schedule(workspaceId);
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

  protected artifacts(task: WorkspaceTask): string {
    return join(this.options.dataDir, "workspace-artifacts", task.workspaceId, task.id);
  }

  protected live(workspaceId: string) {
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

  protected cancelChild(lead: WorkspaceTask, taskId: string) {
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

}
