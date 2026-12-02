import { join } from "node:path";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SessionCreateOpts } from "@simflow/adapters";
import { WorkspaceActionSchema, type RpcParams, type Workspace, type WorkspaceAction, type WorkspaceDetails, type WorkspaceCandidate, type WorkspaceTask, type WorkspaceTeam } from "@simflow/protocol";
import { WorkspaceScopeError } from "@simflow/worktree";
import { WorkspaceCoordinator, errorText, MERGED_OR_CLOSED, SHUTDOWN, type WorkspaceServiceOptions } from "./workspace-coordinator.js";
import { ProjectMeetingService } from "./project-meeting.js";
import { newWorkspaceTask, recordDispatch, TERMINAL } from "./workspace-scheduler.js";
import { entryPrompt, type WorkspaceJob } from "./workspace-runner.js";
import { createCandidate, mergeCandidate, prepareReviewEvidence, validateCandidate } from "./workspace-integrator.js";
import { leadPrompt, parseWorkspaceAction, workerPrompt, workspaceTools } from "./workspace-prompts.js";
import { readRepoProfile } from "./repo-profile.js";

const MALFORMED = "会话未返回有效的任务动作。请按提示以一个 JSON 动作结束。";
const fingerprint = (tasks: WorkspaceTask[]) => JSON.stringify(tasks.map(task => [task.id, task.status, task.finishedAt]));

export class WorkspaceService extends WorkspaceCoordinator {
  private readonly diffSigningKey = randomBytes(32);
  readonly meetings: ProjectMeetingService;

  constructor(options: WorkspaceServiceOptions) {
    super(options);
    this.meetings = new ProjectMeetingService(options.store, options.worktrees, options.dataDir, options.registry, options.readOnlyAgy,
      id => this.project(id), id => this.team(id), input => this.start(input), id => this.state(id), options.broadcast);
  }

  async repoProfile(projectId: string) {
    const repo = this.project(projectId).repo_path;
    const [{ files, recommendedCommand }, branch] = await Promise.all([
      readRepoProfile(repo), this.options.worktrees.getCurrentBranch(repo).catch(() => null),
    ]);
    return { files, recommendedCommand, branch };
  }


  async recover(): Promise<void> {
    for (const workspace of this.db.recoverable()) {
      if (workspace.deletionRequested || workspace.status === "merged" && workspace.candidate) {
        try {
          if (workspace.deletionRequested) await this.delete(workspace.id);
          else await this.merge(workspace.id, workspace.candidate!.sha);
        } catch (error) {
          this.addEntry(workspace.id, { taskId: workspace.leadTaskId, kind: "system", text: `资源回收待重试：${errorText(error)}` });
        }
      } else if (!MERGED_OR_CLOSED.has(workspace.status) || workspace.status === "finished") this.schedule(workspace.id);
    }
  }

  async close(): Promise<void> {
    const meetingsDone = this.meetings.close();
    this.closing = true;
    for (const job of this.jobs.values()) job.abort.abort(new Error(SHUTDOWN));
    this.checks.killActive();
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise).concat(
      meetingsDone,
      [...this.merging.values()].map(job => job.then(() => {})),
      [...this.deletions.values()].map(job => job.then(() => {})),
    ));
    await this.runner.close();
  }

  private nativeControl(task: WorkspaceTask, args: unknown, turnId: string): unknown {
    const job = this.jobs.get(task.id);
    if (!job?.accepting || job.abort.signal.aborted || (turnId && job.turnId && job.turnId !== turnId)) {
      throw new Error("当前轮次无法执行此工具");
    }
    const command = WorkspaceActionSchema.parse(args);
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
    throw new Error("此工具支持 status、dispatch、message、cancel_task。其他动作请在回合结束时提交。");
  }

  private async openSession(task: WorkspaceTask, job: WorkspaceJob): Promise<WorkspaceTask> {
    const solo = this.getWorkspace(task.workspaceId).mode === "solo";
    const readOnly = task.member.capability === "read";
    if (readOnly && task.member.runtime === "agy" && !this.options.readOnlyAgy) throw new Error("未配置沙箱 AGY 运行时");
    const geminiPlan = readOnly && task.member.runtime === "cli:gemini";
    const adapter = readOnly && task.member.runtime === "agy" && this.options.readOnlyAgy
      ? this.options.readOnlyAgy : (solo || task.parentId) && !geminiPlan ? this.options.registry.get(task.member.runtime) :
        this.options.registry.workspaceLead(task.member.runtime, readOnly);
    const tools = !solo && !task.parentId && (task.member.runtime === "codex" || adapter.supportsWorkspaceMcp)
      ? workspaceTools(async (_name, args, _callId, turnId) => this.nativeControl(task, args, turnId))
      : undefined;
    const settings: SessionCreateOpts = {
      cwd: task.member.role === "reviewer" ? this.artifacts(task) : task.worktreePath!, model: task.member.model || undefined, effort: task.member.effort || undefined,
      sandboxMode: readOnly ? "read-only" : "workspace-write", approvalPolicy: "never", mode: readOnly ? "plan" : "accept-edits",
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

  protected async executeTurn(prepared: WorkspaceTask, job: WorkspaceJob, team: WorkspaceTeam): Promise<void> {
    const review = await prepareReviewEvidence(prepared, this.getWorkspace(prepared.workspaceId), this.artifacts(prepared), this.options.worktrees);
    const task = await this.openSession(prepared, job);
    const { signal } = job.abort;
    const workspace = this.getWorkspace(task.workspaceId);
    const isLead = task.parentId === null;
    const before = fingerprint(this.db.tasks(workspace.id).filter(item => item.parentId));
    signal.throwIfAborted();
    const initial = workspace.mode === "solo" ? [
      "你是本任务的执行成员，请在当前独立工作树中直接阅读、修改和验证代码，用自然语言与用户讨论进展。",
      task.member.role !== "lead" && task.member.instructions,
      `目标\n${workspace.goal}`,
    ].filter(Boolean).join("\n\n") : isLead ? leadPrompt({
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
      ...queued.map(entry => `${entry.kind === "user" ? "用户" : "Lead"}追加要求（消息 ${entry.seq}）\n${entryPrompt(entry)}`),
    ].filter(Boolean).join("\n\n");
    const prompt = [initial, projectContext, followUp].filter(Boolean).join("\n\n");
    const reply = await this.runner.run(task, job, queued, prompt);
    if (workspace.mode === "solo") {
      const pending = this.db.pending(task.id).length > 0;
      this.saveTask(this.getTask(workspace.id, task.id), {
        status: pending ? "queued" : "waiting_user", reason: pending ? "处理追加要求" : null,
        activitySummary: pending ? "处理追加要求" : "本轮已完成",
      });
      return;
    }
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
    if (workspace.mode === "solo") {
      const pending = this.db.pending(lead.id).length > 0;
      this.saveTask(this.getTask(workspace.id, lead.id), {
        status: pending ? "queued" : "waiting_user", reason: candidate.error, activitySummary: candidate.validationSummary ?? "候选已生成",
      });
      this.saveWorkspace(this.getWorkspace(workspace.id), {
        status: !pending && candidate.validation !== "failed" ? "ready" : "active", candidate: pending ? null : candidate,
      });
      return;
    }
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

  async prepareCandidate(workspaceId: string): Promise<WorkspaceDetails> {
    const workspace = this.getWorkspace(workspaceId);
    const task = this.getTask(workspaceId, workspace.leadTaskId);
    if (workspace.mode !== "solo" || !task.worktreePath || this.deletions.has(workspaceId) ||
        this.merging.has(workspaceId) || !["active", "ready"].includes(workspace.status)) {
      throw new Error("当前任务无法准备 Solo 候选");
    }
    const existing = this.jobs.get(task.id);
    if (existing && task.status === "validating") {
      await existing.promise;
      return this.state(workspaceId);
    }
    if (task.status !== "waiting_user") throw new Error("请等待本轮 Agent 回复后再验证");
    if (existing) {
      await existing.promise;
      return this.prepareCandidate(workspaceId);
    }
    const job: WorkspaceJob = {
      abort: new AbortController(), promise: Promise.resolve(), accepting: false, steering: Promise.resolve(),
      startedAt: Date.now(), accounting: false, projectId: workspace.projectId, worker: false,
    };
    this.jobs.set(task.id, job);
    this.saveTask(task, { status: "validating", reason: null, activitySummary: "正在验证候选" });
    this.saveWorkspace(workspace, { status: "active", candidate: null });
    job.promise = this.integrate(task, undefined, job).catch(error => {
      const current = this.getTask(workspaceId, task.id);
      const pending = this.db.pending(task.id).length > 0;
      const reason = errorText(error);
      const status = this.deletions.has(workspaceId) ? "cancelled" :
        job.abort.signal.aborted ? "interrupted" : pending ? "queued" : "waiting_user";
      this.saveTask(current, { status, reason, exitUnconfirmed: false });
      this.addEntry(workspaceId, { taskId: task.id, kind: "validation", text: reason });
      throw error;
    }).finally(() => {
      this.jobs.delete(task.id);
      this.schedule(workspaceId);
    });
    await job.promise;
    return this.state(workspaceId);
  }

  private diffToken(task: WorkspaceTask, fromSha: string, tree: string) {
    const signature = createHmac("sha256", this.diffSigningKey).update(JSON.stringify([task.workspaceId, task.id, fromSha, tree])).digest("hex");
    return tree + "." + signature;
  }

  async taskLiveDiff({ workspaceId, taskId, filePath, offset, summaryOnly, snapshotToken }: RpcParams<"workspace/taskLiveDiff">) {
    const workspace = this.getWorkspace(workspaceId);
    const task = this.getTask(workspaceId, taskId);
    const fromSha = task.inputSha ?? workspace.baseSha;
    if (task.member.capability !== "write" || !fromSha) throw new Error("此任务尚无可查看的写工作树");
    const worktrees = this.options.worktrees;
    const cwd = task.worktreePath ?? this.project(workspace.projectId).repo_path;
    const pinned = snapshotToken?.split(".")[0];
    if (snapshotToken && (!pinned || this.diffToken(task, fromSha, pinned) !== snapshotToken)) {
      throw new Error("此差异快照已过期，请在完成评论后刷新");
    }
    const toSha = pinned ?? (task.worktreePath ? await worktrees.worktreeTreeSha(cwd, !!summaryOnly) : task.commitSha);
    if (!toSha) throw new Error("此任务尚无改动快照");
    const diff = await worktrees.getStructuredDiff({ worktreePath: cwd, fromSha, toSha, filePath,
      offset: filePath ? offset ?? 0 : offset, maxBytes: summaryOnly ? 0 : undefined });
    return { ...diff, snapshotToken: this.diffToken(task, fromSha, toSha) };
  }

  private async checkSoloCandidate(workspace: Workspace): Promise<void> {
    if (workspace.mode !== "solo" || workspace.status === "merged") return;
    const candidate = workspace.candidate;
    if (!candidate || !workspace.worktreePath || candidate.validationCommand !== this.team(workspace.projectId).validationCommand ||
        !await this.options.worktrees.isCleanAt(workspace.worktreePath, candidate.leadSha)) {
      throw new Error("验证命令或 Solo 工作树已变化，请重新运行验证");
    }
    const latest = this.getWorkspace(workspace.id);
    if (latest.status !== "ready" || latest.candidate?.sha !== candidate.sha) throw new Error("候选已变化，请重新运行验证");
  }

  async exportBranch(workspaceId: string, expectedCandidateSha: string | undefined, branch: string) {
    const workspace = this.getWorkspace(workspaceId);
    if (branch === workspace.targetBranch) throw new Error("请选择独立于目标分支的名称");
    if (!expectedCandidateSha) {
      const task = this.getTask(workspaceId, workspace.leadTaskId);
      if (workspace.mode !== "solo" || !task.worktreePath || task.status !== "waiting_user" ||
          this.deletions.has(workspaceId) || this.merging.has(workspaceId)) throw new Error("请在 Solo 回复结束后导出当前改动");
      return this.options.worktrees.exportWorkspaceTree(task.worktreePath, branch);
    }
    if (!["ready", "merged"].includes(workspace.status) || workspace.candidate?.sha !== expectedCandidateSha) {
      throw new Error("候选尚未就绪或已变化，请刷新后导出");
    }
    await this.checkSoloCandidate(workspace);
    return this.options.worktrees.exportBranch(this.project(workspace.projectId).repo_path, branch, expectedCandidateSha);
  }

  async diff(workspaceId: string, expectedSha: string, taskId?: string, filePath?: string, offset = 0, summaryOnly = false) {
    const workspace = this.getWorkspace(workspaceId);
    const task = taskId ? this.getTask(workspaceId, taskId) : undefined;
    const fromSha = task ? task.inputSha : workspace.baseSha;
    const toSha = task ? task.commitSha : workspace.candidate?.sha;
    if (task && task.member.capability !== "write") throw new Error("请选择已交付的写子任务");
    if (!fromSha || toSha !== expectedSha) throw new Error("提交已变化，请刷新后查看改动");
    return this.options.worktrees.getStructuredDiff({
      worktreePath: this.project(workspace.projectId).repo_path, fromSha, toSha, filePath, offset: filePath ? offset : undefined, maxBytes: summaryOnly ? 0 : undefined,
    });
  }

  async previewMerge(workspaceId: string, expectedCandidateSha: string) {
    const workspace = this.getWorkspace(workspaceId);
    if (workspace.status !== "ready" || workspace.candidate?.sha !== expectedCandidateSha) throw new Error("候选已变化，请刷新");
    await this.checkSoloCandidate(workspace);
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
      await Promise.allSettled(tasks.flatMap(task => this.jobs.get(task.id)?.promise ?? []));
      const uncertain = this.db.tasks(workspaceId).filter(task => task.status === "interrupted" &&
        (task.exitUnconfirmed ?? ![SHUTDOWN, "用户已停止任务", "用户显式停止任务"].includes(task.reason ?? "")));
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
      await this.checkSoloCandidate(workspace);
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
