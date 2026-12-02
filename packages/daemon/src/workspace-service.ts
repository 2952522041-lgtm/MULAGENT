import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SessionCreateOpts } from "@simflow/adapters";
import { WorkspaceActionSchema, type RpcParams, type Workspace, type WorkspaceAction, type WorkspaceCandidate, type WorkspaceTask, type WorkspaceTeam } from "@simflow/protocol";
import { WorkspaceScopeError } from "@simflow/worktree";
import { WorkspaceCoordinator, errorText, MERGED_OR_CLOSED, SHUTDOWN, type WorkspaceServiceOptions } from "./workspace-coordinator.js";
import { ProjectMeetingService } from "./project-meeting.js";
import { newWorkspaceTask, recordDispatch, TERMINAL } from "./workspace-scheduler.js";
import type { WorkspaceJob } from "./workspace-runner.js";
import { createCandidate, mergeCandidate, prepareReviewEvidence, validateCandidate } from "./workspace-integrator.js";
import { leadPrompt, parseWorkspaceAction, workerPrompt, workspaceTools } from "./workspace-prompts.js";
import { readRepoProfile } from "./repo-profile.js";

const MALFORMED = "会话未返回有效的任务动作。请按提示以一个 JSON 动作结束。";
const fingerprint = (tasks: WorkspaceTask[]) => JSON.stringify(tasks.map(task => [task.id, task.status, task.finishedAt]));

export class WorkspaceService extends WorkspaceCoordinator {
  readonly meetings: ProjectMeetingService;

  constructor(options: WorkspaceServiceOptions) {
    super(options);
    this.meetings = new ProjectMeetingService(options.store, options.worktrees, options.dataDir, options.registry, options.readOnlyAgy,
      id => this.project(id), id => this.team(id), input => this.start(input), id => this.state(id), options.broadcast);
  }

  async repoProfile(projectId: string) {
    const { files, recommendedCommand } = await readRepoProfile(this.project(projectId).repo_path);
    return { files, recommendedCommand };
  }

  meetingState(projectId: string) { return this.meetings.meetingState(projectId); }
  meetingSend(input: RpcParams<"meeting/send">) { return this.meetings.meetingSend(input); }
  meetingHandoff(input: RpcParams<"meeting/handoff">) { return this.meetings.meetingHandoff(input); }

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
    const meetingsDone = this.meetings.close();
    this.closing = true;
    for (const job of this.jobs.values()) job.abort.abort(new Error(SHUTDOWN));
    this.checks.killActive();
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise).concat(
      meetingsDone,
      [...this.merging.values()].map(job => job.then(() => {})),
      [...this.deletions.values()].map(job => job.then(() => {})),
    ));
    await this.evaluations.settle();
    await this.runner.close();
  }

  private evaluation(workspaceId: string, evalId: string) {
    const result = this.db.evaluations(workspaceId).find(row => row.id === evalId);
    if (!result) throw new Error("没有此评测记录");
    return result;
  }

  async evalMedia(workspaceId: string, evalId: string, index: number) {
    return this.evaluations.media(this.evaluation(workspaceId, evalId), index);
  }

  selectEvaluation({ workspaceId, evalId, expectedCandidateSha }: RpcParams<"workspace/selectEvaluation">) {
    const workspace = this.getWorkspace(workspaceId);
    if (workspace.status !== "ready" || workspace.candidate?.sha !== expectedCandidateSha || this.merging.has(workspaceId) || this.deletions.has(workspaceId))
      throw new Error("当前候选正在变化，请刷新后重试");
    const row = this.evaluation(workspaceId, evalId);
    const candidate = row.candidate;
    if (row.status !== "completed" || !candidate || candidate.sha !== row.sha ||
      !["passed", "skipped"].includes(candidate.validation) || candidate.validationCommand !== this.team(workspace.projectId).validationCommand)
      throw new Error("该历史版本缺少当前验证配置下的合入凭据，可导出为分支");
    if (workspace.requireReview || candidate.reviewRequired) {
      const review = candidate.reviewTaskId && this.db.task(candidate.reviewTaskId);
      if (!review || review.workspaceId !== workspaceId || review.reviewOf !== row.sha || review.status !== "succeeded" || review.report?.verdict !== "approve")
        throw new Error("该历史版本缺少独立审查通过的回执");
    }
    const summary = `用户选择历史评测提交 ${row.sha} · ${row.config.metric} = ${row.metrics[row.config.metric]}`;
    return this.db.transaction(() => {
      this.db.addEntry({ taskId: workspace.leadTaskId, kind: "system", text: summary });
      return this.saveWorkspace(workspace, { candidate: { ...candidate, worktreePath: null }, summary });
    });
  }

  async evalImage(workspaceId: string, evalId: string, index: number) {
    const result = this.evaluation(workspaceId, evalId);
    return { dataUrl: "data:image/png;base64," + (await this.evaluations.image(result, index)).toString("base64") };
  }

  private async runEval(lead: WorkspaceTask, job: WorkspaceJob) {
    const workspace = this.getWorkspace(lead.workspaceId);
    const team = this.team(workspace.projectId);
    if (!team.evaluation) throw new Error("请先配置项目评测命令");
    if (!workspace.candidate) throw new Error("请先集成要评测的候选提交");
    const project = this.project(workspace.projectId);
    const row = await this.evaluations.run(workspace.id, workspace.candidate.sha, team.evaluation,
      project.repo_path, team.validationTimeoutSeconds, job.abort.signal, workspace.candidate, project.conda_env ?? undefined);
    this.addEntry(workspace.id, { taskId: lead.id, kind: "validation", text: `评测 ${row.sha} · ${row.status}\n${row.error ?? JSON.stringify(row.metrics)}` });
    return { id: row.id, status: row.status, sha: row.sha, metrics: row.metrics, error: row.error };
  }

  private nativeControl(task: WorkspaceTask, args: unknown, turnId: string): unknown {
    const job = this.jobs.get(task.id);
    if (!job?.accepting || job.abort.signal.aborted || (turnId && job.turnId && job.turnId !== turnId)) {
      throw new Error("当前轮次无法执行此工具");
    }
    const command = WorkspaceActionSchema.parse(args);
    if (command.action === "run_eval") return { status: "end_turn_required", instruction: '请以 {"action":"run_eval"} 结束本轮；评测完成后会自动继续。' };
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
    const readOnly = task.member.capability === "read";
    const strict = this.getWorkspace(task.workspaceId).securityMode === "strict";
    if (strict && !readOnly && !["codex", "agy"].includes(task.member.runtime)) {
      throw new Error("此工作台要求工具审批，请选择 Codex 或 AGY 写成员");
    }
    if ((strict || readOnly) && task.member.runtime === "agy" && !this.options.readOnlyAgy) throw new Error("未配置沙箱 AGY 运行时");
    const geminiPlan = readOnly && task.member.runtime === "cli:gemini";
    const adapter = (strict || readOnly) && task.member.runtime === "agy" && this.options.readOnlyAgy
      ? this.options.readOnlyAgy : task.parentId && !geminiPlan ? this.options.registry.get(task.member.runtime) :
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

  protected async executeTurn(prepared: WorkspaceTask, job: WorkspaceJob, team: WorkspaceTeam): Promise<void> {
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
          this.account(task, job);
          this.saveTask(this.getTask(task.workspaceId, task.id), { status: "validating", reason: "正在评测候选提交" });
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

  async exportBranch(workspaceId: string, expectedCandidateSha: string, branch: string, evalId?: string) {
    const workspace = this.getWorkspace(workspaceId);
    if (evalId ? this.evaluation(workspaceId, evalId).sha !== expectedCandidateSha :
      !["ready", "merged"].includes(workspace.status) || workspace.candidate?.sha !== expectedCandidateSha) {
      throw new Error("候选尚未就绪或已变化，请刷新后导出");
    }
    if (branch === workspace.targetBranch) throw new Error("请选择独立于目标分支的名称");
    return this.options.worktrees.exportBranch(this.project(workspace.projectId).repo_path, branch, expectedCandidateSha);
  }

  async diff(workspaceId: string, expectedSha: string, taskId?: string, filePath?: string, evalId?: string, offset = 0) {
    const workspace = this.getWorkspace(workspaceId);
    const task = taskId ? this.getTask(workspaceId, taskId) : undefined;
    const fromSha = task ? task.inputSha : workspace.baseSha;
    const toSha = task ? task.commitSha : evalId ? this.evaluation(workspaceId, evalId).sha : workspace.candidate?.sha;
    if (task && task.member.capability !== "write") throw new Error("请选择已交付的写子任务");
    if (!fromSha || toSha !== expectedSha) throw new Error("提交已变化，请刷新后查看改动");
    return this.options.worktrees.getStructuredDiff({
      worktreePath: this.project(workspace.projectId).repo_path, fromSha, toSha, filePath, offset: filePath ? offset : undefined, includeAllFiles: true,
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
    const commits = [workspace.baseSha, workspace.candidate?.sha, ...this.db.evaluations(workspace.id).map(row => row.sha), ...tasks.flatMap(task => [task.inputSha, task.commitSha])]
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
