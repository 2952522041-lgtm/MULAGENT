import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRuntimeAdapter, SessionCreateOpts, TurnInput } from "@simflow/adapters";
import type { UnifiedAgentEvent, WorkspaceTask } from "@simflow/protocol";
import { rpcMethods } from "@simflow/protocol";
import { SimFlowStore } from "@simflow/db";
import { WorktreeManager } from "@simflow/worktree";
import { AgentRegistry } from "../packages/daemon/src/agent-registry";
import { WorkspaceService } from "../packages/daemon/src/workspace-service";

import { parseWorkspaceAction } from "../packages/daemon/src/workspace-prompts";

it("recovers one multiline action surrounded by prose and rejects ambiguous recovery", () => {
  const action = { action: "ask", question: "保留 {scope} 吗？" };
  expect(parseWorkspaceAction("说明\n" + JSON.stringify(action, null, 2) + "\n等待答复。")).toEqual(action);
  expect(parseWorkspaceAction(JSON.stringify(action) + '\n{"action":"integrate"}\n结束')).toBeUndefined();
});

interface Session {
  options: SessionCreateOpts;
  turnId: string;
  text: string;
  active: boolean;
  images?: string[];
}

class WorkspaceAdapter implements AgentRuntimeAdapter {
  constructor(readonly supportsWorkspaceMcp = false) {}
  readonly runtime = "codex" as const;
  readonly connectionEpoch = 1;
  readonly sessions = new Map<string, Session>();
  readonly steered: Array<{ sessionId: string; turnId: string; text: string }> = [];
  private readonly listeners = new Set<(event: UnifiedAgentEvent) => void>();
  async start() {}
  async stop() {}
  async listModels() { return []; }
  async createSession(options: SessionCreateOpts) {
    const id = randomUUID();
    this.sessions.set(id, { options, turnId: "", text: "", active: false });
    return id;
  }
  async resumeSession() {}
  async updateSessionModel() {}
  getSessionModel() { return { model: "actual-fixture-model" }; }
  async sendTurn(id: string, input: TurnInput) {
    const session = this.sessions.get(id)!;
    if (session.active) throw new Error("concurrent turn on the same session");
    session.turnId = randomUUID();
    session.active = true;
    session.text = input.text;
    session.images = input.images;
    this.emit({ type: "turn_started", runtime: this.runtime, sessionId: id, turnId: session.turnId });
    return session.turnId;
  }
  async steerTurn(sessionId: string, turnId: string, text: string) {
    const session = this.sessions.get(sessionId)!;
    if (!session.active || session.turnId !== turnId) throw new Error("no active turn to steer");
    this.steered.push({ sessionId, turnId, text });
  }
  async cancelTurn(sessionId: string, turnId: string) {
    const session = this.sessions.get(sessionId)!;
    session.active = false;
    this.emit({ type: "error", runtime: this.runtime, connectionEpoch: 1, sessionId, turnId, code: "TURN_ENDED", message: "stopped", recoverable: false });
  }
  async respondApproval() {}
  onEvent(listener: (event: UnifiedAgentEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: UnifiedAgentEvent) { this.listeners.forEach(listener => listener(event)); }
  reply(id: string, action: unknown) {
    const session = this.sessions.get(id)!;
    expect(session.active).toBe(true);
    session.active = false;
    this.emit({
      type: "turn_complete", runtime: this.runtime, sessionId: id, turnId: session.turnId, finalText: JSON.stringify(action),
    });
  }
}

function writableDirectories(path: string) {
  chmodSync(path, 0o755);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) writableDirectories(join(path, entry.name));
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function fixture(mcp = false, prepare?: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "simflow-workspace-"));
  const repoPath = join(dir, "repo");
  mkdirSync(repoPath);
  const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Workspace Test");
  git("config", "user.email", "workspace@example.test");
  writeFileSync(join(repoPath, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const head = git("rev-parse", "HEAD");
  const store = new SimFlowStore(join(dir, "test.db"));
  const adapter = new WorkspaceAdapter(mcp);
  const worktrees = new WorktreeManager(store, join(dir, "worktrees"));
  const registry = new AgentRegistry({ codex: adapter, agy: adapter }, join(dir, "agent-clis.json"));
  prepare?.(dir);
  const service = new WorkspaceService({ store, registry, worktrees, dataDir: dir, broadcast() {} });
  const project = store.upsertProject({ name: "Workspace Test", repoPath });
  cleanups.push(async () => {
    await service.close();
    store.close();
    writableDirectories(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return { service, adapter, worktrees, project, repoPath, git, head, store };
}

function replyReport(adapter: WorkspaceAdapter, task: WorkspaceTask, verdict?: "approve" | "reject") {
  adapter.reply(task.sessionId!, { action: "report", report: { summary: "fixture delivered", verification: "fixture checked", verdict } });
}

async function activeTask(service: WorkspaceService, adapter: WorkspaceAdapter, workspaceId: string, taskId: string) {
  const task = () => service.state(workspaceId).tasks.find(item => item.id === taskId)!;
  await expect.poll(() => {
    const current = task();
    return current.status === "running" && Boolean(current.sessionId && adapter.sessions.get(current.sessionId)?.active);
  }).toBe(true);
  return task();
}

it("shares discussion turns in order and starts exactly one Lead task only after confirmation", async () => {
  const { service, adapter, project } = fixture();
  const projectId = project.id;
  const question = { projectId, memberIds: ["lead", "architect"], text: "讨论兼容性", requestId: randomUUID() };
  service.meetingSend(question);
  service.meetingSend(question);
  const handoff = { projectId, goal: "保留默认行为", through: 1, requestId: randomUUID() };
  expect(() => service.meetingHandoff(handoff)).toThrow("本轮讨论");
  const active = () => [...adapter.sessions].find(([, session]) => session.active);
  await expect.poll(() => active()?.[1].text).toContain("架构师");
  const [first, session] = active()!;
  expect(session.options).toMatchObject({ sandboxMode: "read-only", mode: "plan" });
  expect(session.options.cwd).not.toBe(project.repo_path);
  expect(session.options.tools).toBeUndefined();
  adapter.reply(first, "使用兼容性标记 ALPHA");
  await expect.poll(() => active()?.[1].text).toContain("兼容性标记 ALPHA");
  adapter.reply(active()![0], "共识：保留默认行为，使用 ALPHA");
  await expect.poll(() => service.meetingState(projectId).speaker).toBeNull();
  expect(service.list(projectId)).toEqual([]);
  const log = service.meetingState(projectId).messages;
  expect(log.map(m => m.kind)).toEqual(["user", "agent", "agent"]);
  expect(() => service.meetingHandoff(handoff)).toThrow("最新结论");
  handoff.through = log.at(-1)!.seq;
  const { workspace } = service.meetingHandoff(handoff);
  expect(workspace.goal).toContain("兼容性标记 ALPHA");
  expect(service.meetingHandoff(handoff).workspace.id).toBe(workspace.id);
  expect(service.list(projectId)).toHaveLength(1);
  expect(service.meetingState(projectId).messages.at(-1)?.workspaceId).toBe(workspace.id);
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "完成" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("finished");
});

it("dispatches durably, enforces parallel slots and dependencies, delivers into the task session, and gates the exact merge", async () => {
  const { service, adapter, project, repoPath, git, head, store } = fixture();
  service.saveTeam(project.id, { ...service.team(project.id), concurrency: 2,
    validationCommand: "test -f a.txt && test -f b.txt && test -f c.txt && cat a.txt b.txt c.txt" });
  const request = { requestId: randomUUID(), projectId: project.id, goal: "Ship fixture files", requireReview: true };
  const { workspace } = service.start(request);
  expect(service.start(request).workspace.id).toBe(workspace.id);
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const leadSession = adapter.sessions.get(lead.sessionId!)!;
  const native = leadSession.options.tools!;
  const dispatch = (key: string, file: string, dependencies: string[] = []) =>
    native.invoke("workspace_control", { action: "dispatch", key, memberId: "developer",
      task: { title: file, deliverable: `write ${file}`, scope: [file], interfaces: "fixture", dependencies, acceptance: "file exists" },
    }, randomUUID(), leadSession.turnId) as Promise<{ taskId: string }>;
  const alpha = await dispatch("a".repeat(120), "a.txt");
  expect((await dispatch("a".repeat(120), "a.txt")).taskId).toBe(alpha.taskId);
  const withdrawn = await dispatch("superseded", "obsolete.txt");
  const cancelled = await native.invoke("workspace_control", { action: "cancel_task", taskId: withdrawn.taskId }, randomUUID(), leadSession.turnId);
  expect(cancelled).toMatchObject({ taskId: withdrawn.taskId });
  await expect.poll(() => service.state(workspace.id).tasks.find(task => task.id === withdrawn.taskId)?.status).toBe("cancelled");
  expect(service.resume(workspace.id, withdrawn.taskId).ok).toBe(false);
  await expect(dispatch("a".repeat(120), "override.txt")).rejects.toThrow("派发键");
  const beta = await dispatch("beta", "b.txt");
  const gamma = await dispatch("gamma", "c.txt");
  const dependent = await dispatch("dependent", "d.txt", [alpha.taskId]);
  const task = (id: string) => service.state(workspace.id).tasks.find(item => item.id === id)!;
  const alphaFirst = await activeTask(service, adapter, workspace.id, alpha.taskId);
  const betaFirst = await activeTask(service, adapter, workspace.id, beta.taskId);
  expect(task(gamma.taskId).status).toBe("queued");
  expect(task(dependent.taskId).status).toBe("queued");
  expect(alphaFirst.worktreePath).not.toBe(betaFirst.worktreePath);
  expect(alphaFirst.effectiveModel).toBe("actual-fixture-model");
  const concurrentTurns = store.workspace.timeline(workspace.id).filter(row => row.endedAt === null);
  expect(concurrentTurns.map(row => row.taskId)).toEqual(expect.arrayContaining([alpha.taskId, beta.taskId]));
  expect(concurrentTurns.every(row => row.inputTokens === null && row.outputTokens === null)).toBe(true);
  const delta = { runtime: "codex", sessionId: betaFirst.sessionId!, turnId: betaFirst.turnId! } as const;
  adapter.emit({ ...delta, type: "text_delta", text: "stream marker" });
  adapter.emit({ ...delta, type: "thinking_delta", text: "activity marker" });
  expect(service.liveOutput(workspace.id, betaFirst.id)).toEqual({ text: "stream marker", thinking: "activity marker" });
  expect(service.history(workspace.id, betaFirst.id).some(row => row.text === "stream marker")).toBe(false);
  expect(() => rpcMethods["workspace/state"].result.parse(service.state(workspace.id))).not.toThrow();

  adapter.reply(alphaFirst.sessionId!, { action: "ask", question: "Which value?" });
  await expect.poll(() => task(alpha.taskId).status).toBe("waiting_user");
  const gammaFirst = await activeTask(service, adapter, workspace.id, gamma.taskId);
  expect(task(beta.taskId).status).toBe("running");
  expect(service.history(workspace.id, beta.taskId).some(row => row.kind === "thinking")).toBe(false);
  expect(task(dependent.taskId).status).toBe("queued");
  const betaMessage = { workspaceId: workspace.id, taskId: beta.taskId, requestId: "direct", content: "beta-marker" };
  const receipt = service.send(betaMessage);
  await expect.poll(() => service.history(workspace.id, beta.taskId).find(item => item.seq === receipt.seq)?.delivery).toBe("delivered");
  expect(service.history(workspace.id, beta.taskId, receipt.seq - 1)[0]).toMatchObject({ seq: receipt.seq, delivery: "delivered" });
  expect(service.history(workspace.id, beta.taskId, receipt.seq).every(entry => entry.seq > receipt.seq)).toBe(true);
  expect(service.send(betaMessage).seq).toBe(receipt.seq);
  expect(adapter.steered).toEqual([{ sessionId: betaFirst.sessionId, turnId: betaFirst.turnId, text: "用户追加要求\nbeta-marker" }]);

  const answer = service.send({ workspaceId: workspace.id, taskId: alpha.taskId, requestId: "answer", content: "alpha-marker" });
  expect(answer.delivery).toBe("queued");
  expect(task(alpha.taskId).status).toBe("queued");
  writeFileSync(join(gammaFirst.worktreePath!, "c.txt"), "gamma-marker");
  replyReport(adapter, gammaFirst);
  const alphaSecond = await activeTask(service, adapter, workspace.id, alpha.taskId);
  expect(alphaSecond.sessionId).toBe(alphaFirst.sessionId);
  expect(alphaSecond.turnId).not.toBe(alphaFirst.turnId);
  expect(adapter.sessions.get(alphaSecond.sessionId!)!.text).toContain("alpha-marker");
  writeFileSync(join(alphaSecond.worktreePath!, "a.txt"), "alpha-marker");
  replyReport(adapter, alphaSecond);
  await expect.poll(() => service.history(workspace.id, alpha.taskId).find(item => item.seq === answer.seq)?.delivery).toBe("delivered");

  const fourth = await activeTask(service, adapter, workspace.id, dependent.taskId);
  expect(readFileSync(join(fourth.worktreePath!, "a.txt"), "utf8")).toBe("alpha-marker");
  writeFileSync(join(fourth.worktreePath!, "d.txt"), "dependency");
  const outside = join(fourth.worktreePath!, "unassigned.txt");
  writeFileSync(outside, "outside");
  replyReport(adapter, fourth);
  const repairing = await activeTask(service, adapter, workspace.id, fourth.id);
  expect(repairing.sessionId).toBe(fourth.sessionId);
  expect(adapter.sessions.get(repairing.sessionId!)!.text).toContain("unassigned.txt");
  expect(repairing.commitSha).toBeNull();
  rmSync(outside);
  replyReport(adapter, repairing);
  writeFileSync(join(betaFirst.worktreePath!, "b.txt"), "beta-marker");
  replyReport(adapter, betaFirst);
  await expect.poll(() => service.state(workspace.id).tasks.filter(item => item.parentId && item.status === "succeeded").length).toBe(4);

  adapter.reply(lead.sessionId!, { action: "integrate" });
  await expect.poll(() => service.state(workspace.id).workspace.candidate?.validation).toBe("passed");
  const candidate = service.state(workspace.id).workspace.candidate!;
  expect(candidate.validationSummary).toContain("alpha-markerbeta-markergamma-marker");
  expect(service.history(workspace.id, beta.taskId)).toContainEqual(expect.objectContaining({ kind: "thinking", text: "activity marker" }));
  const candidateDiff = await service.diff(workspace.id, candidate.sha);
  expect(candidateDiff.files.map(file => file.path)).toContain("a.txt");
  const dependentDiff = await service.diff(workspace.id, task(dependent.taskId).commitSha!, dependent.taskId);
  expect(dependentDiff.files.map(file => file.path)).toEqual(["d.txt"]);
  await expect(service.diff(workspace.id, head)).rejects.toThrow("提交已变化");
  expect(candidate.workerCommits).toMatchObject({ [alpha.taskId]: task(alpha.taskId).commitSha });
  expect(git("rev-parse", "HEAD")).toBe(head);
  await expect(service.merge(workspace.id, candidate.sha)).rejects.toThrow("无法合入");

  const reviewer = await activeTask(service, adapter, workspace.id, candidate.reviewTaskId!);
  expect(reviewer.reviewOf).toBe(candidate.sha);
  expect(adapter.sessions.get(reviewer.sessionId!)?.options.sandboxMode).toBe("read-only");
  const reviewRoot = adapter.sessions.get(reviewer.sessionId!)!.options.cwd;
  expect(readFileSync(join(reviewRoot, "tree", "a.txt"), "utf8")).toBe("alpha-marker");
  expect(readFileSync(join(reviewRoot, "evidence", "review.patch"), "utf8")).toContain("+alpha-marker");
  expect(readFileSync(join(reviewRoot, "evidence", "validation.log"))).toEqual(readFileSync(candidate.validationLog!));
  replyReport(adapter, reviewer, "approve");
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "accepted fixture" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("ready");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
  const exported = "simflow/export/test";
  await service.exportBranch(workspace.id, candidate.sha, exported);
  await service.exportBranch(workspace.id, candidate.sha, exported);
  expect(git("rev-parse", exported)).toBe(candidate.sha);
  expect(git("rev-parse", "HEAD")).toBe(head);
  git("branch", "occupied", head);
  await expect(service.exportBranch(workspace.id, candidate.sha, "occupied")).rejects.toThrow("分支已存在");
  expect(git("rev-parse", "occupied")).toBe(head);
  git("switch", "-c", "different-target");
  await expect(service.merge(workspace.id, candidate.sha)).rejects.toThrow("目标分支");
  expect(git("rev-parse", "HEAD")).toBe(head);
  git("switch", "main");
  const preview = await service.previewMerge(workspace.id, candidate.sha);
  expect(preview.canFastForward).toBe(true);
  git("commit", "--allow-empty", "-m", "parallel delivery");
  await expect(service.merge(workspace.id, candidate.sha, { targetHeadSha: preview.targetHeadSha, mode: "three-way" })).rejects.toThrow("请重新预检");
  const updated = await service.previewMerge(workspace.id, candidate.sha);
  expect(updated.canFastForward).toBe(false);
  expect(updated.hasConflicts).toBe(false);
  const tree = service.state(workspace.id).workspace.worktreePath!;
  writeFileSync(join(tree, "README.md"), "uncommitted tracked edit");
  writeFileSync(join(tree, "ide-cache"), "untracked");
  expect((await service.merge(workspace.id, candidate.sha, { targetHeadSha: updated.targetHeadSha, mode: "three-way" })).status).toBe("merged");
  expect(readFileSync(join(tree, "README.md"), "utf8")).toBe("uncommitted tracked edit");
  execFileSync("git", ["-C", tree, "restore", "--", "README.md"]);
  await service.merge(workspace.id, candidate.sha);
  expect(git("rev-parse", "HEAD^1")).toBe(updated.targetHeadSha);
  expect(git("rev-parse", "HEAD^2")).toBe(candidate.sha);
  expect(store.workspace.timeline(workspace.id).every(row => row.endedAt !== null && row.endedAt >= row.startedAt)).toBe(true);
  expect(service.state(workspace.id).workspace.worktreePath).toBeNull();
  expect(git("worktree", "list")).not.toContain("workspace-" + workspace.id);
  expect(git("branch", "--list", "simflow/workspace-" + workspace.id + "*")).toBe("");
  expect(git("rev-parse", exported)).toBe(candidate.sha);
  expect((await service.diff(workspace.id, task(dependent.taskId).commitSha!, dependent.taskId)).files.map(file => file.path)).toEqual(["d.txt"]);
  expect(readFileSync(join(repoPath, "d.txt"), "utf8")).toBe("dependency");
  await service.delete(workspace.id);
  await service.delete(workspace.id);
  expect(() => service.state(workspace.id)).toThrow("找不到");
  expect(git("for-each-ref", "--format=%(refname)", "refs/simflow/workspaces/" + workspace.id)).toBe("");
  expect(git("rev-parse", exported)).toBe(candidate.sha);
});

it("blocks a clean exit from validation if the command rewrites a tracked file", async () => {
  const { service, adapter, project, git, head } = fixture();
  const original = service.team(project.id);
  service.saveTeam(project.id, { ...original, members: original.members.filter(member => member.role === "lead"), validationCommand: "echo mutated > README.md" });
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Add a line" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  writeFileSync(join(lead.worktreePath!, "README.md"), "requested candidate\n");
  adapter.reply(lead.sessionId!, { action: "integrate" });
  await expect.poll(() => service.state(workspace.id).workspace.candidate?.validation).toBe("failed");
  const candidate = service.state(workspace.id).workspace.candidate!;
  expect(candidate.error).toContain("改变了候选");
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "premature" });
  await expect.poll(() => service.state(workspace.id).tasks[0]?.reason).toContain("先集成并验证");
  await expect(service.merge(workspace.id, candidate.sha)).rejects.toThrow("无法合入");
  expect(git("rev-parse", "HEAD")).toBe(head);
});

it("reopens the same worker session when user input arrives during its snapshot commit", async () => {
  const { service, adapter, worktrees, project } = fixture();
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Work with a late edit" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const leadSession = adapter.sessions.get(lead.sessionId!)!;
  const result = await leadSession.options.tools!.invoke("workspace_control", {
    action: "dispatch", key: "worker", memberId: "developer",
    task: { title: "Write note", deliverable: "Write note", scope: ["note.txt"], interfaces: "Plain text", dependencies: [], acceptance: "check note" },
  }, randomUUID(), leadSession.turnId) as { taskId: string };
  const worker = await activeTask(service, adapter, workspace.id, result.taskId);
  writeFileSync(join(worker.worktreePath!, "note.txt"), "before\n");
  const commit = worktrees.commitWorkspaceChanges.bind(worktrees);
  let release!: () => void;
  let committing = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(worktrees, "commitWorkspaceChanges").mockImplementationOnce(async options => {
    committing = true;
    await gate;
    return commit(options);
  });
  try {
    replyReport(adapter, worker);
    await expect.poll(() => committing).toBe(true);
    const receipt = service.send({ workspaceId: workspace.id, taskId: worker.id, requestId: "late", content: "Use the updated wording" });
    expect(receipt.delivery).toBe("queued");
    release();
    const continued = await activeTask(service, adapter, workspace.id, worker.id);
    expect(continued.sessionId).toBe(worker.sessionId);
    expect(continued.turnId).not.toBe(worker.turnId);
    expect(adapter.sessions.get(continued.sessionId!)!.text).toContain("Use the updated wording");
    await expect.poll(() => service.history(workspace.id, worker.id).find(item => item.seq === receipt.seq)?.delivery).toBe("delivered");
    writeFileSync(join(worker.worktreePath!, "note.txt"), "updated\n");
    replyReport(adapter, continued);
    await expect.poll(() => service.state(workspace.id).tasks.find(item => item.id === worker.id)?.status).toBe("succeeded");
  } finally {
    release();
    spy.mockRestore();
  }
});


it("stops a running worker on delete even when its lead has already failed", async () => {
  const { service, adapter, project, store, git } = fixture();
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Stop remaining worker" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const session = adapter.sessions.get(lead.sessionId!)!;
  const { taskId } = await session.options.tools!.invoke("workspace_control", {
    action: "dispatch", key: "worker", memberId: "developer",
    task: { title: "Work", deliverable: "Write note", scope: ["a.txt"], interfaces: "text", dependencies: [], acceptance: "verify" },
  }, randomUUID(), session.turnId) as { taskId: string };
  const worker = await activeTask(service, adapter, workspace.id, taskId);
  adapter.reply(lead.sessionId!, {});
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, {});
  await expect.poll(() => store.workspace.task(lead.id)?.status).toBe("failed");
  await Promise.all([service.delete(workspace.id), service.delete(workspace.id)]);
  expect(adapter.sessions.get(worker.sessionId!)?.active).toBe(false);
  expect(store.workspace.task(taskId)).toBeUndefined();
  expect(git("worktree", "list")).not.toContain(workspace.id);
});

it("detects repository validation, shares team constraints, and keeps project commands out of presets", async () => {
  const { service, adapter, project, repoPath, git, store } = fixture();
  writeFileSync(join(repoPath, "AGENTS.md"), "Use deterministic seeds");
  writeFileSync(join(repoPath, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  writeFileSync(join(repoPath, "pnpm-lock.yaml"), "");
  git("add", ".");
  git("commit", "-m", "repository profile");
  expect(await service.repoProfile(project.id)).toMatchObject({ recommendedCommand: "pnpm run test" });
  const team = { ...service.team(project.id), sharedInstructions: "Keep reports in Chinese" };
  service.saveTeam(project.id, team);
  store.workspace.savePreset("Simulation", team);
  const [preset] = store.workspace.teamPresets();
  expect(preset?.members).toEqual(team.members);
  expect(preset).not.toHaveProperty("sharedInstructions");
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Review profile" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const prompt = adapter.sessions.get(lead.sessionId!)!.text;
  expect(prompt).toContain("Use deterministic seeds");
  expect(prompt).toContain("Keep reports in Chinese");
});

it("dispatches parallel children through authenticated MCP in one Lead turn and revokes the session on deletion", async () => {
  const { service, adapter, project } = fixture(true);
  const team = service.team(project.id);
  service.saveTeam(project.id, { ...team, members: team.members.map(member => member.role === "lead" ? { ...member, runtime: "agy" } : member) });
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Dispatch two jobs via MCP" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const endpoint = adapter.sessions.get(lead.sessionId!)!.options.workspaceMcp!;
  expect(new URL(endpoint.url).hostname).toBe("127.0.0.1");
  let seq = 0;
  const rpc = (method: string, params: unknown, authorization = "Bearer " + endpoint.token, origin?: string) => fetch(endpoint.url, {
    method: "POST", headers: { "Content-Type": "application/json", authorization, ...(origin && { origin }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  expect((await rpc("tools/list", {}, "Bearer invalid")).status).toBe(401);
  expect((await rpc("tools/list", {}, undefined, "https://example.invalid")).status).toBe(403);
  expect((await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json()).result.protocolVersion).toBe("2025-06-18");
  expect((await (await rpc("tools/list", {})).json()).result.tools[0].name).toBe("workspace_control");
  const results = await Promise.all(["a", "b"].map(async key => {
    const response = await rpc("tools/call", { name: "workspace_control", arguments: { action: "dispatch", key, memberId: "developer",
      task: { title: key, deliverable: key, scope: [key + ".txt"], interfaces: "text", dependencies: [], acceptance: "check" } } });
    const body = await response.json();
    return JSON.parse(body.result.content[0].text).taskId as string;
  }));
  expect(new Set(results).size).toBe(2);
  await Promise.all(results.map(id => activeTask(service, adapter, workspace.id, id)));
  expect(adapter.sessions.get(lead.sessionId!)!.turnId).toBe(lead.turnId);
  await service.delete(workspace.id);
  expect((await rpc("tools/list", {})).status).toBe(401);
});

it("requires an explicit one-time decision for strict workspace tool approvals", async () => {
  const { service, adapter, project } = fixture();
  service.saveTeam(project.id, { ...service.team(project.id), securityMode: "strict" });
  const { workspace } = service.start({ projectId: project.id, requestId: randomUUID(), goal: "Review sensitive operations" });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  expect(adapter.sessions.get(lead.sessionId!)!.options.approvalPolicy).toBe("untrusted");
  const respond = vi.spyOn(adapter, "respondApproval");
  for (const allow of [false, true]) {
    const providerId = randomUUID();
    adapter.emit({ type: "approval_request", runtime: "codex", connectionEpoch: 1, sessionId: lead.sessionId!,
      approvalId: providerId, rpcRequestId: providerId, kind: "command", command: "git push", detail: "请求执行命令" });
    const [view] = service.state(workspace.id).approvals;
    expect(view?.detail).toContain("git push");
    expect(respond).not.toHaveBeenCalled();
    const request = { workspaceId: workspace.id, taskId: lead.id, approvalId: view!.id, allow };
    await expect(service.approve({ ...request, taskId: "another-task" })).rejects.toThrow("已过期");
    await service.approve({ ...request, instruction: allow ? undefined : "先检查远端分支" });
    expect(respond).toHaveBeenCalledWith(providerId, { action: allow ? "allow_once" : "deny" });
    await expect(service.approve(request)).rejects.toThrow("已过期");
    respond.mockClear();
  }
  expect(service.history(workspace.id, lead.id).some(entry => entry.text === "先检查远端分支")).toBe(true);
  const approval = (path: string, kind: "file_write" | "file_read") => {
    const id = randomUUID();
    adapter.emit({ type: "approval_request", runtime: "codex", connectionEpoch: 1, sessionId: lead.sessionId!,
      approvalId: id, rpcRequestId: id, kind, targetPaths: [path], detail: path });
    return id;
  };
  expect(respond).toHaveBeenCalledTimes(0);
  const read = approval("README.md", "file_read");
  expect(respond).toHaveBeenCalledWith(read, { action: "allow_once" });
  approval("README.md", "file_write");
  const pending = service.state(workspace.id).approvals[0]!;
  await service.approve({ workspaceId: workspace.id, taskId: lead.id, approvalId: pending.id, allow: true, remember: true });
  const again = approval("README.md", "file_write");
  expect(respond).toHaveBeenCalledWith(again, { action: "allow_once" });
  const outside = approval("../elsewhere", "file_write");
  expect(respond).toHaveBeenCalledWith(outside, { action: "deny" });
});

it("evaluates the integrated commit, returns plots and compares repeated rounds only within the same benchmark", async () => {
  const { service, store, adapter, project, git } = fixture();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWFsAAAAASUVORK5CYII=";
  const command = "node -e '" + [
    'const fs=require("node:fs"), dir=process.env.SIMFLOW_OUT_DIR',
    'const score=Number(fs.readFileSync("README.md","utf8"))',
    'fs.writeFileSync(dir+"/metrics.json",JSON.stringify({metrics:{loss:score},artifacts:{plots:["trend.png"],video:"rollout.mp4"}}))',
    'fs.writeFileSync(dir+"/rollout.mp4",Buffer.from("000000106674797069736f6d00000000","hex"))',
    'fs.writeFileSync(dir+"/trend.png",Buffer.from("' + png + '","base64"))',
  ].join(";") + "'";
  const team = { ...service.team(project.id), evaluation: { metric: "loss", direction: "minimize" as const, command } };
  service.saveTeam(project.id, team);
  const { workspace } = service.start({ projectId: project.id, goal: "compare candidates", requestId: randomUUID() });
  const activeLead = () => activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const lead = await activeLead();
  async function integrate(value: string) {
    writeFileSync(join(lead.worktreePath!, "README.md"), value);
    adapter.reply(lead.sessionId!, { action: "integrate" });
    await activeLead();
    return service.state(workspace.id).workspace.candidate!.sha;
  }
  const first = await integrate("3");
  async function evaluate() {
    adapter.reply(lead.sessionId!, { action: "run_eval" });
    await activeLead();
    return store.workspace.evaluations(workspace.id).at(-1)!;
  }
  const result = await evaluate();
  expect(result).toMatchObject({ sha: first, status: "completed", metrics: { loss: 3 }, images: ["trend.png"], videos: ["rollout.mp4"] });
  expect(await service.evalImage(workspace.id, result.id, 0)).toEqual({ dataUrl: "data:image/png;base64," + png });
  const session = adapter.sessions.get(lead.sessionId!)!;
  expect(session.images?.map(path => readFileSync(path).toString("base64"))).toEqual([png]);
  const second = await integrate("5");
  expect(await evaluate()).toMatchObject({ sha: second, metrics: { loss: 5 } });
  expect(session.text).toContain(JSON.stringify({ sha: first, value: 3 }));
  service.saveTeam(project.id, { ...team, evaluation: { ...team.evaluation, direction: "maximize" } });
  await evaluate();
  expect(session.text).toContain(JSON.stringify({ sha: second, value: 5 }));
  service.saveTeam(project.id, { ...team, evaluation: { ...team.evaluation, command:
    'echo \'{"metrics":{"loss":9},"artifacts":{"plots":["../other.png"]}}\' > "$SIMFLOW_OUT_DIR/metrics.json"' } });
  expect(await evaluate()).toMatchObject({ status: "failed", metrics: {}, images: [] });
  expect(git("worktree", "list")).not.toContain("-eval-");
  expect(git("rev-parse", "refs/simflow/workspaces/" + workspace.id + "/" + first)).toBe(first);
  expect(service.state(workspace.id).hasEvaluations).toBe(true);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "compare results" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("ready");
  expect((await service.diff(workspace.id, second, lead.id, "README.md")).patch).toContain("+5");
  expect((await service.diff(workspace.id, first, undefined, "README.md", result.id)).patch).toContain("+3");
  expect((await service.exportBranch(workspace.id, first, "best-eval", result.id)).sha).toBe(first);
  expect(() => service.selectEvaluation({ workspaceId: workspace.id, expectedCandidateSha: first, evalId: result.id })).toThrow();
  const restored = service.selectEvaluation({ workspaceId: workspace.id, expectedCandidateSha: second, evalId: result.id });
  expect(restored.candidate?.sha).toBe(first);
  expect((await service.merge(workspace.id, first)).mergeSha).toBe(first);
  expect(git("show", "HEAD:README.md")).toBe("3");
}, 20000);

it("gives a read-only Lead a physical snapshot while keeping the integration tree available", async () => {
  const { service, adapter, project, repoPath } = fixture();
  const team = service.team(project.id);
  service.saveTeam(project.id, { ...team, members: team.members.map(member =>
    member.role === "lead" ? { ...member, capability: "read" } : member) });
  const { workspace } = service.start({ projectId: project.id, goal: "inspect", requestId: randomUUID() });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  expect(lead.worktreePath).not.toBe(service.state(workspace.id).workspace.worktreePath);
  expect(lead.worktreePath).not.toBe(repoPath);
  expect(adapter.sessions.get(lead.sessionId!)!.options).toMatchObject({ cwd: lead.worktreePath, sandboxMode: "read-only" });
  expect(statSync(join(lead.worktreePath!, "README.md")).mode & 0o222).toBe(0);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "checked" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("finished");
  await service.delete(workspace.id);
});

it("preserves an interrupted session until its exit is confirmed, then retries pending deletion", async () => {
  const { service, adapter, project, store } = fixture();
  const { workspace } = service.start({ projectId: project.id, goal: "interrupt", requestId: randomUUID() });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  adapter.emit({ type: "error", code: "PROCESS_EXIT", message: "fixture disconnected", recoverable: false,
    runtime: "codex", connectionEpoch: 1, sessionId: lead.sessionId! });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("interrupted");
  await expect(service.delete(workspace.id)).rejects.toThrow("退出尚未确认");
  expect(service.state(workspace.id).workspace.deletionRequested).toBe(true);
  await expect(service.delete(workspace.id, ["another-task"])).rejects.toThrow("退出尚未确认");
  await expect(service.delete(workspace.id, [lead.id])).resolves.toEqual({ ok: true });
  expect(store.workspace.workspace(workspace.id)).toBeUndefined();
});

it("retires a waiting review and its snapshot on reintegration of the same SHA", async () => {
  const { service, adapter, project } = fixture();
  const { workspace } = service.start({ projectId: project.id, goal: "review twice", requestId: randomUUID(), requireReview: true });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  writeFileSync(join(lead.worktreePath!, "README.md"), "review me");
  adapter.reply(lead.sessionId!, { action: "integrate" });
  const candidate = () => service.state(workspace.id).workspace.candidate;
  await expect.poll(() => candidate()?.reviewTaskId).toBeTruthy();
  const first = await activeTask(service, adapter, workspace.id, candidate()!.reviewTaskId!);
  adapter.reply(first.sessionId!, { action: "ask", question: "Review details?" });
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "integrate" });
  await expect.poll(() => service.state(workspace.id).tasks.find(task => task.id === first.id)).toMatchObject({ status: "cancelled", worktreePath: null });
  expect(existsSync(first.worktreePath!)).toBe(false);
  expect(candidate()!.sha).toBe(first.reviewOf);
  const second = await activeTask(service, adapter, workspace.id, candidate()!.reviewTaskId!);
  expect(second.id).not.toBe(first.id);
  replyReport(adapter, second, "approve");
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "approved" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("ready");
});

it("streams parallel discussion from an isolated snapshot and stops before the Lead summary", async () => {
  const { service, adapter, project } = fixture();
  service.meetingSend({ projectId: project.id, memberIds: ["architect", "reviewer", "lead"], text: "compare plans", requestId: randomUUID() });
  await expect.poll(() => [...adapter.sessions.values()].filter(session => session.active).length).toBe(2);
  for (const [id, session] of adapter.sessions) {
    const event = { runtime: "codex" as const, sessionId: id, turnId: session.turnId };
    adapter.emit({ type: "thinking_delta", ...event, text: "private chain" });
    expect(service.meetingState(project.id).live).toContainEqual(expect.objectContaining({ status: "正在思考…", text: "" }));
    adapter.emit({ type: "tool_call_start", ...event, toolName: "read", args: {}, callId: "read1" });
    expect(service.meetingState(project.id).live).toContainEqual(expect.objectContaining({ status: "正在查看代码…" }));
    adapter.emit({ type: "text_delta", runtime: "codex", sessionId: id, turnId: session.turnId, text: "partial" });
  }
  expect(service.meetingState(project.id).live.map(item => item.text)).toEqual(["partial", "partial"]);
  expect(service.meetings.stop(project.id).ok).toBe(true);
  await expect.poll(() => service.meetingState(project.id).speaker).toBeNull();
  expect(adapter.sessions.size).toBe(2);
  expect(service.meetingState(project.id).live).toEqual([]);
});

it("keeps evaluation outside the Lead turn and resumes with its remaining budget", async () => {
  const { service, adapter, project } = fixture();
  const team = { ...service.team(project.id), taskBudgetSeconds: 2, evaluation: {
    command: `sleep 2.3 && echo '{"score":1}' > "$SIMFLOW_OUT_DIR/metrics.json"`, direction: "maximize" as const, metric: "score" } };
  service.saveTeam(project.id, team);
  const { workspace } = service.start({ projectId: project.id, goal: "budget", requestId: randomUUID() });
  const active = () => activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const lead = await active();
  adapter.reply(lead.sessionId!, { action: "integrate" });
  await active();
  adapter.reply(lead.sessionId!, { action: "run_eval" });
  await expect.poll(() => service.state(workspace.id).tasks[0]).toMatchObject({ status: "validating", activeSince: null });
  await expect.poll(() => adapter.sessions.get(lead.sessionId!)?.text, { timeout: 6000 }).toContain('"score":1');
}, 10000);

it("pages through a large single-file diff without losing multibyte text", async () => {
  const { worktrees, repoPath, git, head } = fixture();
  writeFileSync(join(repoPath, "large.txt"), "评测结果\n".repeat(4000) + "tail\n");
  git("add", "large.txt");
  git("commit", "-m", "large change");
  const options = { worktreePath: repoPath, fromSha: head, toSha: git("rev-parse", "HEAD"), filePath: "large.txt" };
  const full = await worktrees.getStructuredDiff(options);
  const pages: string[] = [];
  let offset: number | undefined = 0;
  do {
    const page = await worktrees.getStructuredDiff({ ...options, maxBytes: 4096, offset });
    pages.push(page.patch);
    offset = page.nextOffset;
  } while (offset !== undefined);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.join("")).toEqual(full.patch);
});

it("reaps abandoned meeting snapshots and retires the old SHA without touching live owners", async () => {
  let stale: string, live: string;
  const { service, adapter, project, git } = fixture(false, dir => {
    const parent = join(dir, "meeting-snapshots");
    stale = join(parent, randomUUID());
    live = join(parent, process.pid + "-" + randomUUID());
    mkdirSync(parent, { recursive: true });
    mkdirSync(stale, { mode: 0o555 });
    mkdirSync(live, { recursive: true });
  });
  async function round() {
    service.meetingSend({ projectId: project.id, memberIds: ["lead"], text: "inspect", requestId: randomUUID() });
    const current = () => [...adapter.sessions.entries()].find(([, session]) => session.active);
    await expect.poll(current).toBeDefined();
    const [id, session] = current()!;
    adapter.reply(id, "OK");
    await expect.poll(() => service.meetingState(project.id).speaker).toBeNull();
    return session.options.cwd;
  }
  const first = await round();
  expect(existsSync(stale!)).toBe(false);
  expect(existsSync(live!)).toBe(true);
  expect(await round()).toBe(first);
  expect(adapter.sessions.size).toBe(1);
  git("commit", "--allow-empty", "-m", "next revision");
  const second = await round();
  expect(existsSync(first)).toBe(false);
  expect(existsSync(second)).toBe(true);
  expect(adapter.sessions.size).toBe(2);
});
