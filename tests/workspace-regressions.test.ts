import { routedMeetingMentions } from "@simflow/protocol";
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
import { createRpcDispatcher } from "../packages/daemon/src/rpc-router";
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
  const worktrees = new WorktreeManager(join(dir, "worktrees"));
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
  return { service, adapter, worktrees, project, repoPath, git, head, store, registry, dir };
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
  const { id: channelId } = service.meetings.createChannel({ projectId, name: "方案", memberIds: ["lead", "architect"] });
  const question = { channelId, text: "讨论兼容性", requestId: randomUUID() };
  service.meetings.meetingSend(question);
  service.meetings.meetingSend(question);
  const handoff = { channelId, mode: "swarm" as const, goal: "保留默认行为", through: 1, requestId: randomUUID() };
  expect(() => service.meetings.meetingHandoff(handoff)).toThrow("本轮讨论");
  const active = () => [...adapter.sessions].find(([, session]) => session.active);
  await expect.poll(() => active()?.[1].text).toContain("架构师");
  const [first, session] = active()!;
  expect(session.options).toMatchObject({ sandboxMode: "read-only", mode: "plan" });
  expect(session.options.cwd).not.toBe(project.repo_path);
  expect(session.options.tools).toBeUndefined();
  adapter.reply(first, "使用兼容性标记 ALPHA");
  await expect.poll(() => active()?.[1].text).toContain("兼容性标记 ALPHA");
  adapter.reply(active()![0], "共识：保留默认行为，使用 ALPHA");
  await expect.poll(() => service.meetings.meetingState(channelId).running).toBe(false);
  expect(service.list(projectId)).toEqual([]);
  const log = service.meetings.meetingState(channelId).messages;
  expect(log.map(m => m.kind)).toEqual(["user", "agent", "agent"]);
  expect(() => service.meetings.meetingHandoff(handoff)).toThrow("最新结论");
  handoff.through = log.at(-1)!.seq;
  const { workspace } = service.meetings.meetingHandoff(handoff);
  expect(workspace.goal).toContain("兼容性标记 ALPHA");
  expect(service.meetings.meetingHandoff(handoff).workspace.id).toBe(workspace.id);
  expect(service.list(projectId)).toHaveLength(1);
  expect(service.meetings.meetingState(channelId).messages.at(-1)?.workspaceId).toBe(workspace.id);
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
  const board = service.board(workspace.id);
  for (const kind of ["dispatch", "report", "lead", "question", "validation"]) {
    expect(board).toContainEqual(expect.objectContaining({ kind }));
  }
  expect(board).toContainEqual(expect.objectContaining({ kind: "question", taskId: alpha.taskId, role: "developer" }));
  expect(board.map(row => row.seq)).toEqual(board.map(row => row.seq).toSorted((a, b) => a-b));
  expect(service.board(workspace.id, 2)).toEqual(board.slice(-2));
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
  service.send({ workspaceId: workspace.id, taskId: reviewer.id, content: "请复核验证结论", requestId: randomUUID() });
  await expect(service.previewMerge(workspace.id, candidate.sha)).rejects.toThrow();
  const followup = await activeTask(service, adapter, workspace.id, reviewer.id);
  replyReport(adapter, followup, "approve");
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "follow-up accepted" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("ready");
  expect(service.state(workspace.id).workspace.candidate?.reviewTaskId).toBe(reviewer.id);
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
  const decisions = vi.spyOn(adapter, "respondApproval");
  for (const [path, action] of [["README.md", "allow_once"], [join(repoPath, "README.md"), "deny"]] as const) {
    const approvalId = randomUUID();
    adapter.emit({ type: "approval_request", runtime: "codex", connectionEpoch: 1, sessionId: lead.sessionId!,
      approvalId, rpcRequestId: approvalId, kind: "file_read", targetPath: path, detail: path });
    expect(decisions).toHaveBeenCalledWith(approvalId, { action });
  }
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
  expect(service.stop(workspace.id, lead.id)).toEqual({ ok: false });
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
  const { id: channelId } = service.meetings.createChannel({ projectId: project.id, name: "审查", memberIds: ["architect", "reviewer", "lead"] });
  service.meetings.meetingSend({ channelId, text: "compare plans", requestId: randomUUID() });
  await expect.poll(() => [...adapter.sessions.values()].filter(session => session.active).length).toBe(2);
  for (const [id, session] of adapter.sessions) {
    const event = { runtime: "codex" as const, sessionId: id, turnId: session.turnId };
    adapter.emit({ type: "thinking_delta", ...event, text: "private chain" });
    expect(service.meetings.meetingState(channelId).activeSpeakers).toContainEqual(expect.objectContaining({ status: "正在思考…", text: "" }));
    adapter.emit({ type: "tool_call_start", ...event, toolName: "read", args: {}, callId: "read1" });
    expect(service.meetings.meetingState(channelId).activeSpeakers).toContainEqual(expect.objectContaining({ status: "正在查看代码…" }));
    adapter.emit({ type: "text_delta", runtime: "codex", sessionId: id, turnId: session.turnId, text: "partial" });
  }
  expect(service.meetings.meetingState(channelId).activeSpeakers.map(item => item.text)).toEqual(["partial", "partial"]);
  expect(service.meetings.stop(channelId).ok).toBe(true);
  await expect.poll(() => service.meetings.meetingState(channelId).running).toBe(false);
  expect(adapter.sessions.size).toBe(2);
  expect(service.meetings.meetingState(channelId).activeSpeakers).toEqual([]);
});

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
  const { id: channelId } = service.meetings.createChannel({ projectId: project.id, name: "Lead", memberIds: ["lead"] });
  async function round() {
    service.meetings.meetingSend({ channelId, text: "inspect", requestId: randomUUID() });
    const current = () => [...adapter.sessions.entries()].find(([, session]) => session.active);
    await expect.poll(current).toBeDefined();
    const [id, session] = current()!;
    adapter.reply(id, "OK");
    await expect.poll(() => service.meetings.meetingState(channelId).running).toBe(false);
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

it("keeps Solo in one natural-language worktree, steers inline reviews, validates and safely merges the chosen snapshot", async () => {
  const { service, project, adapter, repoPath, head, git } = fixture(true);
  const team = service.team(project.id);
  service.saveTeam(project.id, { ...team, validationCommand: 'test -f "新文件 [1].txt"' });
  const request = { requestId: randomUUID(), projectId: project.id, goal: "改进欢迎信息", mode: "solo" as const };
  expect(() => service.start({ ...request, memberId: "reviewer" })).toThrow("可写");
  const { workspace } = service.start(request);
  expect(service.start(request).workspace.id).toBe(workspace.id);
  expect(() => service.start({ ...request, memberId: "lead" })).toThrow("另一个");
  const task = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  expect(task.member.id).toBe("developer");
  expect(task.worktreePath).not.toBe(repoPath);
  const session = adapter.sessions.get(task.sessionId!)!;
  expect(session.options.tools).toBeUndefined();
  expect(session.options.workspaceMcp).toBeUndefined();
  expect(session.text).not.toContain("workspace_control");
  expect(session.text).not.toContain('{"action"');

  const tree = task.worktreePath!;
  const local = (...args: string[]) => execFileSync("git", ["-C", tree, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(tree, "committed.txt"), "first\n");
  local("add", ".");
  local("commit", "-qm", "local work");
  writeFileSync(join(tree, "staged.txt"), "staged\n");
  local("add", "staged.txt");
  writeFileSync(join(tree, "README.md"), "new greeting\n");
  const file = "新文件 [1].txt";
  writeFileSync(join(tree, file), "初稿\n");
  writeFileSync(join(tree, "image.bin"), Buffer.from([0, 1, 2]));
  const status = local("status", "--porcelain");
  const scope = { workspaceId: workspace.id, taskId: task.id };
  const diff = await service.taskLiveDiff(scope);
  expect(diff.files.map(item => item.path).sort()).toEqual(["README.md", "committed.txt", "image.bin", "staged.txt", file]);
  expect(diff.files.find(item => item.path === "image.bin")?.binary).toBe(true);
  expect(diff).toMatchObject({ fromSha: head, totalAdditions: 4, totalDeletions: 1 });
  expect(local("status", "--porcelain")).toEqual(status);
  expect((await service.taskLiveDiff({ ...scope, filePath: file })).patch).toContain("+初稿");
  const inlineComment = { filePath: file, startLine: 1, endLine: 1, side: "new" as const, codeSnippet: "初稿" };
  const send = { ...scope, content: "请写明版本", inlineComment, requestId: randomUUID() };
  const entry = service.send(send);
  expect(service.send(send).seq).toBe(entry.seq);
  expect(() => service.send({ ...send, inlineComment: { ...inlineComment, endLine: 2 } })).toThrow("请求 ID");
  await expect.poll(() => adapter.steered.at(-1)?.text).toContain(file + ":L1-L1");
  expect(service.history(workspace.id, task.id).find(item => item.seq === entry.seq)).toMatchObject({ inlineComment, delivery: "delivered" });
  adapter.reply(task.sessionId!, "已更新，欢迎继续检查。");
  await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("waiting_user");
  service.send({ ...scope, requestId: randomUUID(), content: "继续润色" });
  const second = await activeTask(service, adapter, workspace.id, task.id);
  expect(second.sessionId).toBe(task.sessionId);
  writeFileSync(join(tree, file), "版本 1\n");
  adapter.reply(task.sessionId!, "改好了");
  await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("waiting_user");

  const originalPage = await service.taskLiveDiff({ ...scope, filePath: file, snapshotToken: diff.snapshotToken });
  expect(originalPage.toSha).toBe(diff.toSha);
  expect(originalPage.patch).toContain("+初稿");
  const snapshot = await service.exportBranch(workspace.id, undefined, "solo-before-validation");
  expect((await service.exportBranch(workspace.id, undefined, "solo-before-validation")).sha).toBe(snapshot.sha);
  expect(git("show", snapshot.sha + ":" + file)).toBe("版本 1");
  expect(local("status", "--porcelain")).not.toBe("");
  const validated = await service.prepareCandidate(workspace.id);
  const sha = validated.workspace.candidate!.sha;
  expect(validated.workspace).toMatchObject({ mode: "solo", status: "ready", candidate: { validation: "passed" } });
  expect(validated.tasks).toHaveLength(1);
  expect(validated.tasks[0]?.status).toBe("waiting_user");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(await service.exportBranch(workspace.id, sha, "solo-delivery")).toMatchObject({ sha });
  writeFileSync(join(tree, file), "版本 2\n");
  await expect(service.merge(workspace.id, sha)).rejects.toThrow("重新运行验证");
  await expect(service.exportBranch(workspace.id, sha, "outdated")).rejects.toThrow("重新运行验证");
  service.saveTeam(project.id, { ...team, validationCommand: "exit 1" });
  const failed = await service.prepareCandidate(workspace.id);
  expect(failed.workspace.candidate?.validation).toBe("failed");
  await expect(service.merge(workspace.id, failed.workspace.candidate!.sha)).rejects.toThrow("无法合入");
  service.saveTeam(project.id, { ...team, validationCommand: "true" });
  const final = (await service.prepareCandidate(workspace.id)).workspace.candidate!.sha;
  const preview = await service.previewMerge(workspace.id, final);
  await service.merge(workspace.id, final, { targetHeadSha: preview.targetHeadSha, mode: "ff" });
  expect(readFileSync(join(repoPath, file), "utf8")).toBe("版本 2\n");
  expect((await service.taskLiveDiff(scope)).files).toHaveLength(5);
  expect(service.history(workspace.id, task.id).find(row => row.seq === entry.seq)?.inlineComment).toEqual(inlineComment);
});

it("keeps a Solo turn resumable after a user stop", async () => {
  const { service, project, adapter } = fixture();
  const { workspace } = service.start({ mode: "solo", memberId: "lead", projectId: project.id, goal: "Solo", requestId: randomUUID() });
  const task = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  expect(service.stop(workspace.id, task.id).ok).toBe(true);
  await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("interrupted");
  expect(service.resume(workspace.id, task.id).ok).toBe(true);
  expect((await activeTask(service, adapter, workspace.id, task.id)).sessionId).toBe(task.sessionId);
});

it.each([true, false])("deletes a Solo session on the first request after confirmed exit (stop first: %s)", async stopFirst => {
  const { service, adapter, project, store } = fixture();
  const { workspace } = service.start({ mode: "solo", projectId: project.id, goal: "delete Solo", requestId: randomUUID() });
  const task = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  if (stopFirst) {
    expect(service.stop(workspace.id, task.id).ok).toBe(true);
    await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("interrupted");
  }
  await expect(service.delete(workspace.id)).resolves.toEqual({ ok: true });
  expect(store.workspace.workspace(workspace.id)).toBeUndefined();
});

it("queues review messages during Solo validation and deletes an actively validating task cleanly", async () => {
  const { service, project, adapter, worktrees } = fixture();
  const team = service.team(project.id);
  service.saveTeam(project.id, { ...team, validationCommand: "true" });
  const { workspace } = service.start({ mode: "solo", projectId: project.id, goal: "review during validation", requestId: randomUUID() });
  const task = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  adapter.reply(task.sessionId!, "ready");
  await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("waiting_user");
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const verify = vi.spyOn(worktrees, "verifyValidationTree").mockImplementationOnce(() => hold);
  const preparing = service.prepareCandidate(workspace.id);
  try {
    await expect.poll(() => verify.mock.calls.length).toBe(1);
    const entry = service.send({ workspaceId: workspace.id, taskId: task.id, requestId: randomUUID(), content: "small correction" });
    expect(entry.delivery).toBe("queued");
  } finally { release(); }
  await preparing;
  expect(service.state(workspace.id).workspace.candidate).toBeNull();
  await activeTask(service, adapter, workspace.id, task.id);
  expect(adapter.sessions.get(task.sessionId!)?.text).toContain("small correction");
  adapter.reply(task.sessionId!, "fixed");
  await expect.poll(() => service.state(workspace.id).tasks[0]?.status).toBe("waiting_user");
  service.saveTeam(project.id, { ...team, validationCommand: "sleep 30" });
  const interrupted = service.prepareCandidate(workspace.id).catch(error => error);
  await expect.poll(() => service.state(workspace.id).workspace.candidate?.validation).toBe("pending");
  expect(await service.delete(workspace.id)).toEqual({ ok: true });
  expect(await interrupted).toBeInstanceOf(Error);
  expect(service.list(project.id)).toEqual([]);
});

it("limits roundtable follow-ups, uses each preceding round, and gives Lead the final synthesis", async () => {
  const { service, adapter, project } = fixture();
  const meetings = service.meetings;
  service.saveTeam(project.id, { ...service.team(project.id), concurrency: 1 });
  const channel = meetings.createChannel({ projectId: project.id, name: "评审", memberIds: ["architect", "reviewer", "lead"], maxRounds: 2 });
  meetings.meetingSend({ channelId: channel.id, text: "@all 比较方案", requestId: randomUUID() });
  const active = () => [...adapter.sessions].filter(([, s]) => s.active);
  async function reply(member: string, fragment: string, text: string) {
    await expect.poll(() => active()[0]?.[1].text).toContain("你是项目讨论中的" + member);
    expect(active()).toHaveLength(1);
    const [id, turn] = active()[0]!;
    expect(turn.text).toContain(fragment);
    adapter.reply(id, text);
  }
  await reply("架构师", "比较方案", "版本一，请 @审查员 确认");
  await reply("审查员", "比较方案", "倾向方案 A");
  await reply("审查员", "版本一", "同意方案 A，@架构师 建议补测试");
  await reply("Lead", "建议补测试", "共识是方案 A");
  await expect.poll(() => meetings.meetingState(channel.id).running).toBe(false);
  expect(meetings.meetingState(channel.id).messages.filter(m => m.kind === "agent").map(m => [m.memberId, m.round]))
    .toEqual([["architect", 1], ["reviewer", 1], ["reviewer", 2], ["lead", 2]]);
  expect(meetings.channels(project.id)[0]).toMatchObject({ running: false, lastMessage: JSON.stringify("共识是方案 A") });
});

it("interjects during a round and fences stale output, retries, stop and channel deletion", async () => {
  const { service, adapter, project } = fixture();
  const meetings = service.meetings;
  const { id: channelId } = meetings.createChannel({ projectId: project.id, name: "设计", memberIds: ["architect", "reviewer", "lead"] });
  meetings.meetingSend({ channelId, text: "@架构师 原始问题", requestId: randomUUID() });
  const active = () => [...adapter.sessions].filter(([, s]) => s.active);
  await expect.poll(() => active().length).toBe(1);
  const [staleId, stale] = active()[0]!;
  const next = { channelId, text: "@审查员 新要求", requestId: randomUUID() };
  meetings.meetingSend(next); meetings.meetingSend(next);
  expect(() => meetings.meetingSend({ ...next, text: "different" })).toThrow("请求 ID");
  adapter.emit({ type: "turn_complete", runtime: "codex", sessionId: staleId, turnId: stale.turnId, finalText: "stale result" });
  await expect.poll(() => active()[0]?.[1].text).toContain("你是项目讨论中的审查员");
  const [id, turn] = active()[0]!;
  adapter.emit({ type: "tool_call_start", runtime: "codex", sessionId: id, turnId: turn.turnId, callId: "r", toolName: "read", args: { path: "README.md" } });
  adapter.emit({ type: "tool_call_end", runtime: "codex", sessionId: id, turnId: turn.turnId, callId: "r", ok: true, outputSummary: "found" });
  adapter.reply(id, "new result");
  await expect.poll(() => meetings.meetingState(channelId).running).toBe(false);
  const log = meetings.meetingState(channelId).messages;
  expect(log.map(m => m.kind)).toEqual(["user", "user", "agent"]);
  expect(log[2]).toMatchObject({ memberId: "reviewer", toolCalls: [{ id: "r", name: "read", ok: true, summary: expect.stringContaining("README.md") }] });
  meetings.meetingSend({ channelId, text: "stop", requestId: randomUUID() });
  meetings.deleteChannel(channelId);
  await expect.poll(() => active().length).toBe(0);
  expect(meetings.channels(project.id)).toHaveLength(0);
});

it("keeps private sessions isolated, inherits channel updates, syncs once, and hands the private outcome to Solo", async () => {
  const { service, adapter, project, store } = fixture();
  const meetings = service.meetings;
  const { id: channelId } = meetings.createChannel({ projectId: project.id, name: "产品", memberIds: ["architect", "lead"] });
  const scope = { projectId: project.id, channelId, memberId: "architect" };
  const active = () => [...adapter.sessions].find(([, s]) => s.active);
  meetings.meetingSend({ channelId, text: "@lead group decision", requestId: randomUUID() });
  await expect.poll(active).toBeDefined();
  adapter.reply(active()![0], "group-alpha");
  await expect.poll(() => meetings.meetingState(channelId).running).toBe(false);
  const send = { ...scope, text: "private question", requestId: randomUUID() };
  meetings.dmSend(send); meetings.dmSend(send);
  await expect.poll(() => active()?.[1].text).toContain("group-alpha");
  const [dmId, first] = active()!;
  expect(first.options).toMatchObject({ sandboxMode: "read-only", mode: "plan" });
  adapter.reply(dmId, "private-beta");
  await expect.poll(() => meetings.dmState(scope).running).toBe(false);
  expect(meetings.meetingState(channelId).messages.map(m => m.text).join(" ")).not.toContain("private-beta");
  expect(meetings.dmState({ projectId: project.id, memberId: "architect" }).messages).toEqual([]);
  meetings.meetingSend({ channelId, text: "@lead second", requestId: randomUUID() });
  await expect.poll(active).toBeDefined(); adapter.reply(active()![0], "group-gamma");
  await expect.poll(() => meetings.meetingState(channelId).running).toBe(false);
  meetings.dmSend({ ...scope, text: "what changed?", requestId: randomUUID() });
  await expect.poll(() => active()?.[1].text).toContain("group-gamma");
  expect(active()![0]).toBe(dmId);
  expect(active()![1].text).not.toContain("group-alpha");
  adapter.reply(dmId, "latest-private");
  await expect.poll(() => meetings.dmState(scope).running).toBe(false);
  const sync = { ...scope, summary: "approved excerpt", requestId: randomUUID() };
  meetings.dmSyncToChannel(sync); meetings.dmSyncToChannel(sync);
  expect(meetings.meetingState(channelId).messages.filter(m => m.kind === "system")).toHaveLength(1);
  expect(meetings.meetingState(channelId).messages.at(-1)).toMatchObject({ text: expect.stringContaining("来自与 架构师 的 1v1 讨论结论") });
  const handoff = { ...scope, mode: "solo" as const, goal: "implement", requestId: randomUUID() };
  expect(() => meetings.dmHandoff({ ...handoff, targetMemberId: "architect" })).toThrow("可写成员");
  const result = meetings.dmHandoff({ ...handoff, targetMemberId: "developer" });
  expect(result.workspace).toMatchObject({ mode: "solo", goal: expect.stringContaining("latest-private") });
  expect(meetings.dmHandoff({ ...handoff, targetMemberId: "developer" }).workspace.id).toBe(result.workspace.id);
  expect(result.tasks).toHaveLength(1);
  expect(meetings.dmState(scope).messages.at(-1)).toMatchObject({ kind: "handoff", workspaceId: result.workspace.id });
  const reopened = new SimFlowStore(store.db.name);
  try {
    expect(reopened.meetings.dmMessages(scope)).toEqual(meetings.dmState(scope).messages);
    expect(reopened.meetings.messages(channelId)).toEqual(meetings.meetingState(channelId).messages);
  } finally { reopened.close(); }
});

it("validates the channel contract and preserves a source-less DM when another channel is removed", async () => {
  expect(rpcMethods["meeting/createChannel"].params.safeParse({ projectId: "p", name: "R", memberIds: ["lead"], maxRounds: 6 }).success).toBe(false);
  const { service, project, adapter, store } = fixture();
  const meetings = service.meetings;
  const channel = meetings.createChannel({ projectId: project.id, name: "A", memberIds: ["lead"] });
  expect(meetings.updateChannel({ channelId: channel.id, name: "B", maxRounds: 1 })).toMatchObject({ name: "B", maxRounds: 1 });
  const scope = { projectId: project.id, memberId: "lead" };
  const text = { ...scope, text: "independent", requestId: randomUUID() };
  meetings.dmSend(text); meetings.dmSend(text);
  const active = () => [...adapter.sessions].find(([, s]) => s.active);
  await expect.poll(active).toBeDefined();
  meetings.deleteChannel(channel.id);
  expect(meetings.dmState(scope).running).toBe(true);
  meetings.dmStop(scope);
  expect(meetings.dmState(scope)).toMatchObject({ running: false, live: null });
  const other = store.upsertProject({ name: "other", repoPath: "/repo/other" });
  expect(meetings.dmState({ ...scope, projectId: other.id }).messages).toEqual([]);
  expect(meetings.dmState(scope).messages).toHaveLength(1);
});

it("recreates the meeting service on restart and replays persisted RPC history into a fresh read-only session", async () => {
  const { service, registry, store, project, adapter, dir, worktrees } = fixture();
  const rpc = createRpcDispatcher({ workspace: service, registry, store, broadcast() {} });
  const { id } = await rpc("meeting/createChannel", { projectId: project.id, name: "持久化", memberIds: ["lead"] }) as { id: string };
  const scope = { projectId: project.id, channelId: id, memberId: "lead" };
  const first = { ...scope, text: "恢复方案", requestId: randomUUID() };
  await rpc("meeting/dmSend", first);
  const active = () => [...adapter.sessions].find(([, s]) => s.active);
  await expect.poll(active).toBeDefined();
  adapter.reply(active()![0], "saved private reply");
  await expect.poll(() => service.meetings.dmState(scope).running).toBe(false);
  await service.close();
  const reopened = new SimFlowStore(store.db.name);
  const resumed = new WorkspaceService({ store: reopened, worktrees, registry, dataDir: dir, broadcast() {} });
  try {
    const next = createRpcDispatcher({ workspace: resumed, registry, store: reopened, broadcast() {} });
    await resumed.recover();
    expect(await next("meeting/channels", { projectId: project.id })).toHaveLength(1);
    await next("meeting/dmSend", first);
    const restored = await next("meeting/dmState", scope);
    expect(restored).toMatchObject({ running: false, live: null, messages: [{ kind: "user" }, { kind: "agent" }] });
    await next("meeting/dmSend", { ...first, text: "继续", requestId: randomUUID() });
    await expect.poll(() => active()?.[1].text).toContain("saved private reply");
    expect(active()![1].options).toMatchObject({ sandboxMode: "read-only", mode: "plan" });
    await next("meeting/dmStop", scope);
  } finally { await resumed.close(); reopened.close(); }
});

it("keeps an active channel snapshot readable until its turn ends while a DM acquires a newer HEAD", async () => {
  const { service, project, adapter, git, repoPath } = fixture();
  const meetings = service.meetings;
  const { id: channelId } = meetings.createChannel({ projectId: project.id, name: "并行检查", memberIds: ["architect"] });
  writeFileSync(join(repoPath, "local-only.txt"), "uncommitted");
  meetings.meetingSend({ channelId, requestId: randomUUID(), text: "inspect the current commit" });
  const active = () => [...adapter.sessions].filter(([, s]) => s.active);
  await expect.poll(() => active().length).toBe(1);
  const [first, group] = active()[0]!;
  expect(existsSync(join(group.options.cwd, "local-only.txt"))).toBe(false);
  expect(statSync(join(group.options.cwd, "README.md")).mode & 0o222).toBe(0);
  writeFileSync(join(repoPath, "README.md"), "new HEAD");
  git("add", "README.md"); git("commit", "-m", "changed during meeting");
  const scope = { projectId: project.id, channelId, memberId: "architect" };
  meetings.dmSend({ ...scope, requestId: randomUUID(), text: "inspect privately" });
  await expect.poll(() => active().length).toBe(2);
  const [second, dm] = active().find(([key]) => key !== first)!;
  expect(readFileSync(join(dm.options.cwd, "README.md"), "utf8")).toBe("new HEAD");
  expect(readFileSync(join(group.options.cwd, "README.md"), "utf8")).toBe("base\n");
  adapter.reply(second, "private done"); adapter.reply(first, "group done");
  await expect.poll(() => existsSync(group.options.cwd)).toBe(false);
  expect(existsSync(dm.options.cwd)).toBe(true);
});

it("supports the alternate channel-to-Solo and DM-to-Swarm exits with scope-local handoff request IDs", async () => {
  const { service, project, store } = fixture();
  const meetings = service.meetings;
  const { id: channelId } = meetings.createChannel({ projectId: project.id, name: "计划", memberIds: ["lead"] });
  const scope = { projectId: project.id, memberId: "lead", channelId };
  const message = store.meetings.append(channelId, { kind: "agent", author: "Lead", text: "group decision" });
  store.meetings.appendDm(scope, { kind: "agent", author: "Lead", text: "private decision" });
  const requestId = randomUUID();
  const solo = meetings.meetingHandoff({ channelId, mode: "solo", memberId: "developer", goal: "group task", through: message.seq, requestId });
  const swarm = meetings.dmHandoff({ ...scope, mode: "swarm", goal: "private task", requestId, requireReview: true });
  expect(solo.workspace.mode).toBe("solo");
  expect(solo.tasks[0]?.member.id).toBe("developer");
  expect(swarm.workspace).toMatchObject({ mode: "swarm", requireReview: true, goal: expect.stringContaining("private decision") });
  expect(swarm.tasks[0]?.member.role).toBe("lead");
  expect(swarm.workspace.id).not.toBe(solo.workspace.id);
  expect(solo.workspace.goal).not.toContain("private decision");
});

it("delivers a line review into a finished Swarm worker even after dependents have used its first commit", async () => {
  const { service, adapter, project } = fixture();
  const { workspace } = service.start({ projectId: project.id, goal: "revise a delivered branch", requestId: randomUUID() });
  const lead = await activeTask(service, adapter, workspace.id, workspace.leadTaskId);
  const session = adapter.sessions.get(lead.sessionId!)!;
  const dispatch = (key: string, dependencies: string[]) => session.options.tools!.invoke("workspace_control", {
    action: "dispatch", key, memberId: "developer",
    task: { title: key, deliverable: key, interfaces: "shared", scope: [key], acceptance: "checked", dependencies },
  }, randomUUID(), session.turnId) as Promise<{ taskId: string }>;
  const first = await dispatch("lib.txt", []);
  const next = await dispatch("use.txt", [first.taskId]);
  const worker = await activeTask(service, adapter, workspace.id, first.taskId);
  writeFileSync(join(worker.worktreePath!, "lib.txt"), "initial\n");
  replyReport(adapter, worker);
  const dependent = await activeTask(service, adapter, workspace.id, next.taskId);
  writeFileSync(join(dependent.worktreePath!, "use.txt"), "usage\n");
  replyReport(adapter, dependent);
  await expect.poll(() => service.state(workspace.id).tasks.find(t => t.id === dependent.id)?.status).toBe("succeeded");
  adapter.reply(lead.sessionId!, { action: "integrate" });
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "finish", summary: "done" });
  await expect.poll(() => service.state(workspace.id).workspace.status).toBe("ready");
  service.send({ workspaceId: workspace.id, taskId: worker.id, content: "rename the constant", requestId: randomUUID(),
    inlineComment: { filePath: "lib.txt", side: "new", startLine: 1, endLine: 1, codeSnippet: "initial" } });
  expect(service.state(workspace.id).workspace.candidate).toBeNull();
  expect((await activeTask(service, adapter, workspace.id, worker.id)).sessionId).toBe(worker.sessionId);
  expect(adapter.sessions.get(worker.sessionId!)!.text).toContain("lib.txt:L1-L1");
  expect(service.board(workspace.id)).toContainEqual(expect.objectContaining({ relatedTaskId: worker.id, kind: "system" }));
  writeFileSync(join(worker.worktreePath!, "lib.txt"), "revised\n");
  replyReport(adapter, worker);
  await activeTask(service, adapter, workspace.id, lead.id);
  adapter.reply(lead.sessionId!, { action: "integrate" });
  await activeTask(service, adapter, workspace.id, lead.id);
  const candidate = service.state(workspace.id).workspace.candidate!;
  expect(readFileSync(join(candidate.worktreePath!, "lib.txt"), "utf8")).toBe("revised\n");
  expect(readFileSync(join(candidate.worktreePath!, "use.txt"), "utf8")).toBe("usage\n");
});

it("distills group and private execution briefs by source, preserving disagreements and deduplicating syncs, rounds and the goal", async () => {
  const { service, project, store } = fixture();
  const meetings = service.meetings;
  const { id: channelId } = meetings.createChannel({ projectId: project.id, name: "取舍", memberIds: ["lead", "developer", "architect"] });
  const scope = { projectId: project.id, channelId, memberId: "architect" };
  const goal = "保留 README 原文并补充示例。";
  const sync = "统一示例单位为米。";
  const opinion = "建议在示例后增加验证命令。";
  const risk = "风险是旧客户端仍然使用毫米。";
  const append = (kind: "user" | "agent", author: string, text: string, role?: "developer" | "architect" | "lead") =>
    store.meetings.append(channelId, { kind, author, text, role, memberId: role });
  append("user", "你", goal);
  append("user", "你", "必须保留旧命令行参数。");
  append("agent", "Lead", "需保留长句" + "甲".repeat(1800), "lead");
  append("agent", "开发者", opinion, "developer");
  append("agent", "开发者", opinion, "developer");
  append("agent", "架构师", opinion, "architect");
  append("agent", "架构师", "背景".repeat(3000) + "。\n" + risk, "architect");
  append("agent", "Lead", "共识是保持兼容；先补文档，再调整默认单位。", "lead");
  store.meetings.appendDm(scope, { kind: "agent", author: "架构师", text: opinion });
  meetings.dmSyncToChannel({ ...scope, summary: sync, requestId: randomUUID() });
  const dmBrief = meetings.dmHandoff({ ...scope, goal, mode: "solo", targetMemberId: "developer", requestId: randomUUID() }).workspace.goal;
  const through = meetings.meetingState(channelId).messages.at(-1)!.seq;
  const groupBrief = meetings.meetingHandoff({ channelId, through, goal, mode: "swarm", requestId: randomUUID() }).workspace.goal;
  for (const brief of [dmBrief, groupBrief]) {
    for (const heading of ["Lead 总结", "已确认的私聊结论", "用户补充", "分歧与待定事项", "成员主要观点"]) expect(brief).toContain(heading);
    for (const item of [goal, sync, opinion, risk]) expect(brief.split(item)).toHaveLength(2);
    expect(brief).toContain("必须保留旧命令行参数");
    expect(brief).toContain("需保留长句");
    expect(brief).toContain("先补文档，再调整默认单位");
    expect(brief).not.toContain("背景背景");
    expect(brief).not.toContain("来自与 架构师 的 1v1 讨论结论");
  }
});

it("routes ambiguous display names to the selected ID and ignores quoted broadcast examples in replies", () => {
  const members = [{ id: "lead", name: "Lead" }, { id: "second", name: "Lead" }];
  expect(routedMeetingMentions("@Lead 请确认", members, ["second"])).toEqual(["second"]);
  expect(routedMeetingMentions("示例 `@all`", members, [], true)).toEqual([]);
  expect(routedMeetingMentions("请 @all 确认", members, [], true)).toEqual(["all"]);
});
