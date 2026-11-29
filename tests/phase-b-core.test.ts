import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeAdapter, SessionCreateOpts, SessionResumeOpts, TurnInput } from "@simflow/adapters";
import {
  parseReview,
  startSimFlowDaemon,
  type DaemonMergeResult,
  type DaemonRunDiffResult,
  type DaemonRunState,
} from "@simflow/daemon";
import { WorktreeManager } from "@simflow/worktree";
import { SimFlowStore } from "@simflow/db";
import { validateWorkflowGraph, WorkflowEngine } from "@simflow/engine";
import type { ApprovalDecision, ModelDescriptor, UnifiedAgentEvent, WorkflowGraphSpec } from "@simflow/protocol";

const dirs: string[] = [];
function tempDir(prefix = "simflow-phase-b-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    try {
      execFileSync("chmod", ["-R", "u+w", dir]);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function initRepo(repoDir: string, files: Record<string, string>): string {
  mkdirSync(repoDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "SimFlow Test"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "simflow@test.invalid"]);
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-qm", "init"]);
  return execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

function loadTemplate(): WorkflowGraphSpec {
  return JSON.parse(readFileSync("templates/workflows/mujoco-dual-agent-loop.simflow.json", "utf8"));
}

async function openRpcClient(port: number, token: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("ws connect failed"));
  });
  const rpc = <T>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      const onMessage = (event: MessageEvent) => {
        const msg = JSON.parse(String(event.data)) as { id?: string; result?: T; error?: string };
        if (msg.id !== id) return;
        socket.removeEventListener("message", onMessage);
        if (msg.error) reject(new Error(msg.error));
        else resolve(msg.result as T);
      };
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { rpc, socket, close: () => socket.close() };
}

class MockAdapter implements AgentRuntimeAdapter {
  public connectionEpoch = 1;
  private listeners = new Set<(ev: UnifiedAgentEvent) => void>();
  public sessions = new Map<string, SessionCreateOpts>();
  public resumedIds: string[] = [];
  public failResume = false;
  public approvalResults = new Map<string, ApprovalDecision>();
  private approvalWaiters = new Map<string, (decision: ApprovalDecision) => void>();
  private seq = 0;

  constructor(
    public readonly runtime: "codex" | "agy",
    private readonly handler: (ctx: {
      sessionId: string;
      session: SessionCreateOpts;
      text: string;
      emitApproval: (req: {
        kind: "command" | "file_read" | "file_write" | "network" | "other";
        targetPath?: string;
        command?: string;
        detail: string;
      }) => Promise<ApprovalDecision>;
    }) => string | Promise<string>,
  ) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async listModels(): Promise<ModelDescriptor[]> {
    return [{ id: "m1", displayName: "M1", provider: this.runtime, supportedEfforts: ["high"], supportsVision: false }];
  }
  async createSession(opts: SessionCreateOpts): Promise<string> {
    const id = `${this.runtime}_s_${++this.seq}`;
    this.sessions.set(id, opts);
    return id;
  }
  async resumeSession(sessionId: string, opts?: SessionResumeOpts): Promise<void> {
    if (this.failResume) throw new Error("session expired");
    this.resumedIds.push(sessionId);
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, { cwd: opts?.cwd ?? process.cwd(), sandboxMode: "danger-full-access", mode: "auto" });
    }
  }
  async updateSessionModel(): Promise<void> {}
  async cancelTurn(): Promise<void> {}
  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    this.approvalResults.set(approvalId, decision);
    const waiter = this.approvalWaiters.get(approvalId);
    if (waiter) {
      this.approvalWaiters.delete(approvalId);
      waiter(decision);
    }
  }
  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendTurn(sessionId: string, input: TurnInput): Promise<string> {
    const turnId = `${this.runtime}_t_${++this.seq}`;
    const session = this.sessions.get(sessionId)!;
    queueMicrotask(async () => {
      for (const fn of this.listeners) fn({ type: "turn_started", runtime: this.runtime, sessionId, turnId });
      try {
        const emitApproval = (req: {
          kind: "command" | "file_read" | "file_write" | "network" | "other";
          targetPath?: string;
          command?: string;
          detail: string;
        }) =>
          new Promise<ApprovalDecision>((resolve) => {
            const approvalId = `${this.runtime}_appr_${++this.seq}`;
            this.approvalWaiters.set(approvalId, resolve);
            for (const fn of this.listeners) {
              fn({
                type: "approval_request",
                runtime: this.runtime,
                connectionEpoch: this.connectionEpoch,
                sessionId,
                approvalId,
                rpcRequestId: approvalId,
                kind: req.kind,
                targetPath: req.targetPath,
                command: req.command,
                detail: req.detail,
              });
            }
          });
        const finalText = await this.handler({ sessionId, session, text: input.text, emitApproval });
        for (const fn of this.listeners) {
          fn({ type: "turn_complete", runtime: this.runtime, sessionId, turnId, finalText });
        }
      } catch (error) {
        for (const fn of this.listeners) {
          fn({
            type: "error",
            runtime: this.runtime,
            connectionEpoch: this.connectionEpoch,
            sessionId,
            turnId,
            code: "TURN_ENDED",
            message: error instanceof Error ? error.message : String(error),
            recoverable: false,
          });
        }
      }
    });
    return turnId;
  }
}

describe("Phase B Core: OPT-02 Diff/Merge, OPT-03 Permissions/Approval, OPT-04 Parallel/Join, OPT-05/06 Resilience", () => {
  it("OPT-02: provides cumulative/iteration/per-file diff, handles legacy missing baseline, previews merge conflicts, and safely merges to target", async () => {
    const root = tempDir("simflow-diff-merge-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");
    initRepo(repo, { "a.py": "a = 1\n", "b.py": "b = 1\n" });

    const codex = new MockAdapter("codex", () => "ok");
    const agy = new MockAdapter("agy", () => "ok");
    const daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client = await openRpcClient(daemon.port, daemon.authToken);
    try {
      const proj = await client.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "DiffMerge" });
      const run = await client.rpc<{ id: string; worktree_path: string; base_sha: string }>("runs/create", {
        projectId: proj.id,
      });
      expect(run.base_sha).toMatch(/^[a-f0-9]{40}$/i);

      // Commit 1 edits a.py, Commit 2 edits b.py
      writeFileSync(join(run.worktree_path, "a.py"), "a = 2\n");
      execFileSync("git", ["-C", run.worktree_path, "add", "."]);
      execFileSync("git", ["-C", run.worktree_path, "commit", "-qm", "edit a"]);
      const sha1 = execFileSync("git", ["-C", run.worktree_path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

      writeFileSync(join(run.worktree_path, "b.py"), "b = 2\n");
      execFileSync("git", ["-C", run.worktree_path, "add", "."]);
      execFileSync("git", ["-C", run.worktree_path, "commit", "-qm", "edit b"]);
      const sha2 = execFileSync("git", ["-C", run.worktree_path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

      const sim1 = daemon.store.recordSimIteration({
        runId: run.id, generation: 1, iteration: 1, attempt: 1, commitSha: sha1,
        manifest: { eligible: true }, runnerStatus: "completed", reportStatus: "valid", passed: false, exploded: false,
        primaryMetricName: "traj_rmse_m", primaryMetricValue: 0.05,
      });
      const sim2 = daemon.store.recordSimIteration({
        runId: run.id, generation: 1, iteration: 2, attempt: 1, commitSha: sha2,
        manifest: { eligible: true }, runnerStatus: "completed", reportStatus: "valid", passed: true, exploded: false,
        primaryMetricName: "traj_rmse_m", primaryMetricValue: 0.01,
      });

      // Cumulative diff covers BOTH a.py and b.py
      const cumDiff = await client.rpc<DaemonRunDiffResult>("runs/diff", { runId: run.id, mode: "cumulative" });
      expect(cumDiff.files.map((f) => f.path).sort()).toEqual(["a.py", "b.py"]);
      expect(cumDiff.patch).toContain("a = 2");
      expect(cumDiff.patch).toContain("b = 2");

      // Single-file filter returns only a.py
      const fileDiff = await client.rpc<DaemonRunDiffResult>("runs/diff", { runId: run.id, mode: "cumulative", filePath: "a.py" });
      expect(fileDiff.files.map((f) => f.path)).toEqual(["a.py"]);
      expect(fileDiff.patch).not.toContain("b = 2");

      // Iteration diff for sim2 shows only b.py (delta from sim1)
      const iterDiff = await client.rpc<DaemonRunDiffResult>("runs/diff", { runId: run.id, mode: "iteration", simIterationId: sim2.id });
      expect(iterDiff.files.map((f) => f.path)).toEqual(["b.py"]);

      // Dirty target repo must be detected by merge preview and rejected on confirm
      daemon.store.updateRunStatus(run.id, "awaiting_merge");
      writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");
      const dirtyPreview = await client.rpc<DaemonMergeResult>("runs/mergeToTarget", { runId: run.id, dryRun: true });
      expect(dirtyPreview.dryRun).toBe(true);
      if (dirtyPreview.dryRun) {
        expect(dirtyPreview.cleanWorktree).toBe(false);
        expect(dirtyPreview.dirtyFiles).toContain("dirty.txt");
      }
      await expect(client.rpc("runs/mergeToTarget", { runId: run.id, confirm: true })).rejects.toThrow(/未提交改动/);
      rmSync(join(repo, "dirty.txt"));

      // Conflicting commit on main must be detected by merge-tree preview without touching main
      writeFileSync(join(repo, "a.py"), "a = 999 # conflict on main\n");
      execFileSync("git", ["-C", repo, "add", "."]);
      execFileSync("git", ["-C", repo, "commit", "-qm", "conflict on main"]);
      const conflictPreview = await client.rpc<DaemonMergeResult>("runs/mergeToTarget", { runId: run.id, dryRun: true });
      expect(conflictPreview.dryRun).toBe(true);
      if (conflictPreview.dryRun) {
        expect(conflictPreview.hasConflicts).toBe(true);
      }
      await expect(client.rpc("runs/mergeToTarget", { runId: run.id, confirm: true })).rejects.toThrow(/冲突/);

      // Reset main back to base so clean merge succeeds
      execFileSync("git", ["-C", repo, "reset", "--hard", run.base_sha]);
      const cleanPreview = await client.rpc<DaemonMergeResult>("runs/mergeToTarget", { runId: run.id, dryRun: true });
      expect(cleanPreview.dryRun).toBe(true);
      if (cleanPreview.dryRun) {
        expect(cleanPreview.cleanWorktree).toBe(true);
        expect(cleanPreview.hasConflicts).toBe(false);
        expect(cleanPreview.affectedFiles.map((f) => f.path).sort()).toEqual(["a.py", "b.py"]);
      }

      const merged = await client.rpc<DaemonMergeResult>("runs/mergeToTarget", { runId: run.id, confirm: true });
      expect(merged.dryRun).toBe(false);
      expect(daemon.store.getRun(run.id)?.status).toBe("completed");
      expect(readFileSync(join(repo, "a.py"), "utf8")).toBe("a = 2\n");
      expect(readFileSync(join(repo, "b.py"), "utf8")).toBe("b = 2\n");

      // Legacy run with base_sha = NULL returns missingBaseline notice
      daemon.store.db.prepare("UPDATE workflow_runs SET base_sha = NULL WHERE id = ?").run(run.id);
      const legacyDiff = await client.rpc<DaemonRunDiffResult>("runs/diff", { runId: run.id, mode: "cumulative" });
      expect(legacyDiff.missingBaseline).toBe(true);
      expect(sim1.id).toBeTruthy();
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it("OPT-03: preserves default full_access, enforces explicit role_read_only isolation, and routes PolicyEngine ASK_HUMAN through decisions/respondApproval", async () => {
    const root = tempDir("simflow-perm-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");
    initRepo(repo, { "src/ctrl.py": "k = 1\n" });

    const observedSessions: Array<{ role: string; sandboxMode?: string; mode?: string; cwd: string }> = [];
    const approvalDecisions: Record<string, ApprovalDecision> = {};

    const codex = new MockAdapter("codex", async (ctx) => {
      if (ctx.text.includes("（architect）")) {
        observedSessions.push({ role: "architect", sandboxMode: ctx.session.sandboxMode, mode: ctx.session.mode, cwd: ctx.session.cwd });
        if (ctx.session.sandboxMode === "read-only") {
          // PolicyEngine must AUTO_DENY writing business source
          approvalDecisions.archWrite = await ctx.emitApproval({
            kind: "file_write",
            targetPath: join(ctx.session.cwd, "src/ctrl.py"),
            detail: "edit src/ctrl.py",
          });
          // PolicyEngine must ASK_HUMAN for command
          approvalDecisions.archCmd = await ctx.emitApproval({
            kind: "command",
            command: "python3 --version",
            detail: "run python3 --version",
          });
        }
        return "# Spec";
      }
      return "ok";
    });
    const agy = new MockAdapter("agy", async (ctx) => {
      if (ctx.text.includes("（lead_dev）")) {
        observedSessions.push({ role: "lead_dev", sandboxMode: ctx.session.sandboxMode, mode: ctx.session.mode, cwd: ctx.session.cwd });
        writeFileSync(join(ctx.session.cwd, "src/ctrl.py"), "k = 2\n");
        return "updated ctrl.py";
      }
      if (ctx.text.includes("（reviewer）")) {
        observedSessions.push({ role: "reviewer", sandboxMode: ctx.session.sandboxMode, mode: ctx.session.mode, cwd: ctx.session.cwd });
        return JSON.stringify({ approved: true, severity: "none", summary: "ok", issues: [] });
      }
      return "ok";
    });

    const workflow = loadTemplate();
    // Keep only architect -> dev -> review (no sim) for fast verification
    workflow.nodes = workflow.nodes.filter((n) => ["codex_architect", "agy_neon_dev", "agy_carbon_review"].includes(n.id));
    workflow.edges = workflow.edges.filter((e) => ["e_arch_to_dev", "e_dev_to_review"].includes(e.id));
    for (const e of workflow.edges) e.breakpoint = false;

    const daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client = await openRpcClient(daemon.port, daemon.authToken);
    try {
      // 1. Default project without permissionPolicy runs in full_access
      const proj = await client.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "PermTest" });
      const fullRun = await client.rpc<{ id: string; worktree_path: string }>("runs/create", { projectId: proj.id, workflow });
      await client.rpc("workflow/start", { runId: fullRun.id });
      await expect.poll(() => daemon.store.getRun(fullRun.id)?.status, { timeout: 10_000 }).toBe("completed");
      expect(observedSessions.every((s) => s.sandboxMode === "danger-full-access")).toBe(true);

      // 2. Explicit role_read_only isolates architect & reviewer in frozen snapshot + read-only sandbox while lead_dev commits
      observedSessions.length = 0;
      const roRun = await client.rpc<{ id: string; worktree_path: string }>("runs/create", {
        projectId: proj.id,
        workflow,
        permissionPolicy: "role_read_only",
      });
      await client.rpc("workflow/start", { runId: roRun.id });

      // Wait for ASK_HUMAN approval_waiting decision on architect command
      await expect.poll(
        () => daemon.store.listPendingDecisions(roRun.id).filter((d) => d.kind === "approval").length,
        { timeout: 10_000 },
      ).toBe(1);
      const pendingApproval = daemon.store.listPendingDecisions(roRun.id).find((d) => d.kind === "approval")!;

      // Approve via RPC
      const resp = await client.rpc<{ resolved: boolean }>("decisions/respondApproval", {
        runId: roRun.id,
        decisionId: pendingApproval.id,
        action: "allow_once",
      });
      expect(resp.resolved).toBe(true);

      await expect.poll(() => daemon.store.getRun(roRun.id)?.status, { timeout: 10_000 }).toBe("completed");

      const archObs = observedSessions.find((s) => s.role === "architect")!;
      const devObs = observedSessions.find((s) => s.role === "lead_dev")!;
      const revObs = observedSessions.find((s) => s.role === "reviewer")!;
      expect(archObs.sandboxMode).toBe("read-only");
      expect(archObs.mode).toBe("plan");
      expect(archObs.cwd).toContain("snapshots");
      expect(revObs.sandboxMode).toBe("read-only");
      expect(revObs.mode).toBe("plan");
      expect(revObs.cwd).toContain("snapshots");
      expect(devObs.sandboxMode).toBe("danger-full-access");
      expect(devObs.cwd).toBe(roRun.worktree_path);

      expect(approvalDecisions.archWrite?.action).toBe("deny");
      expect(approvalDecisions.archCmd?.action).toBe("allow_once");
      // Lead dev commit succeeded
      expect(readFileSync(join(roRun.worktree_path, "src/ctrl.py"), "utf8")).toBe("k = 2\n");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it("OPT-04: runs parallel check.shell branches concurrently and merges Diamond topology once via control.join", async () => {
    const root = tempDir("simflow-parallel-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");
    initRepo(repo, { "main.py": "print('ok')\n" });

    // Diamond WITHOUT control.join must be rejected by validator
    const badDiamond: WorkflowGraphSpec = {
      schemaVersion: "1.0",
      name: "Bad Diamond",
      entryNodeId: "start",
      worktreeMode: "shared_run_with_locks",
      nodes: [
        { id: "start", type: "control.router", role: "router", label: "分叉", position: { x: 0, y: 0 }, config: { routingMode: "all_matches", reuseSession: false } },
        { id: "chk_a", type: "check.shell", role: "check", label: "Check A", position: { x: 0, y: 100 }, config: { checkCommand: "echo a", reuseSession: false } },
        { id: "chk_b", type: "check.shell", role: "check", label: "Check B", position: { x: 200, y: 100 }, config: { checkCommand: "echo b", reuseSession: false } },
        { id: "final", type: "agent.codex", role: "custom", label: "下游汇总", position: { x: 100, y: 200 }, config: { reuseSession: true } },
      ],
      edges: [
        { id: "e1", kind: "forward", source: "start", sourcePort: "control", target: "chk_a", targetPort: "control", breakpoint: false },
        { id: "e2", kind: "forward", source: "start", sourcePort: "control", target: "chk_b", targetPort: "control", breakpoint: false },
        { id: "e3", kind: "forward", source: "chk_a", sourcePort: "check_report", target: "final", targetPort: "check_report", breakpoint: false },
        { id: "e4", kind: "forward", source: "chk_b", sourcePort: "check_report", target: "final", targetPort: "check_report", breakpoint: false },
      ],
    };
    const badVal = validateWorkflowGraph(badDiamond);
    expect(badVal.ok).toBe(false);
    expect(badVal.errors.join("\n")).toContain("control.join");

    // Diamond WITH control.join executes chk_a and chk_b in parallel, then final ONCE with merged envelope
    const goodDiamond: WorkflowGraphSpec = {
      schemaVersion: "1.0",
      name: "Parallel Checks + Join",
      entryNodeId: "start",
      worktreeMode: "shared_run_with_locks",
      maxConcurrency: 4,
      nodes: [
        { id: "start", type: "control.router", role: "router", label: "分叉", position: { x: 0, y: 0 }, config: { routingMode: "all_matches", reuseSession: false } },
        { id: "chk_pytest", type: "check.shell", role: "check", label: "pytest", position: { x: 0, y: 100 }, config: { checkCommand: "sleep 0.35 && echo PYTEST_OK", reuseSession: false } },
        { id: "chk_ruff", type: "check.shell", role: "check", label: "ruff", position: { x: 200, y: 100 }, config: { checkCommand: "sleep 0.35 && echo RUFF_OK", reuseSession: false } },
        { id: "merge", type: "control.join", role: "join", label: "并行汇合", position: { x: 100, y: 200 }, config: { joinStrategy: "all", reuseSession: false } },
        { id: "final", type: "agent.codex", role: "custom", label: "最终总结", position: { x: 100, y: 300 }, config: { reuseSession: true } },
      ],
      edges: [
        { id: "e1", kind: "forward", source: "start", sourcePort: "control", target: "chk_pytest", targetPort: "control", breakpoint: false },
        { id: "e2", kind: "forward", source: "start", sourcePort: "control", target: "chk_ruff", targetPort: "control", breakpoint: false },
        { id: "e3", kind: "forward", source: "chk_pytest", sourcePort: "check_report", target: "merge", targetPort: "check_report", breakpoint: false },
        { id: "e4", kind: "forward", source: "chk_ruff", sourcePort: "check_report", target: "merge", targetPort: "check_report", breakpoint: false },
        { id: "e5", kind: "forward", source: "merge", sourcePort: "control", target: "final", targetPort: "control", breakpoint: false },
      ],
    };
    expect(validateWorkflowGraph(goodDiamond).ok).toBe(true);

    let finalCalls = 0;
    let finalPrompt = "";
    const codex = new MockAdapter("codex", (ctx) => {
      finalCalls += 1;
      finalPrompt = ctx.text;
      return "merged ok";
    });
    const agy = new MockAdapter("agy", () => "ok");

    const daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client = await openRpcClient(daemon.port, daemon.authToken);
    try {
      const proj = await client.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Parallel" });
      const run = await client.rpc<{ id: string }>("runs/create", { projectId: proj.id, workflow: goodDiamond });

      const t0 = Date.now();
      await client.rpc("workflow/start", { runId: run.id });
      await expect.poll(() => daemon.store.getRun(run.id)?.status, { timeout: 10_000 }).toBe("completed");
      const elapsedMs = Date.now() - t0;

      // Two 350ms checks ran concurrently: should be well under serial 700ms+ overhead (check < 680ms with snapshot export margin? Check overlap directly via events!)
      expect(finalCalls).toBe(1);
      expect(finalPrompt).toContain("PYTEST_OK");
      expect(finalPrompt).toContain("RUFF_OK");
      expect(finalPrompt).toContain("已汇合 2 路分支");

      const events = daemon.store.listRunEventsAfter(run.id, 0);
      const startedIndices = events
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e.kind === "node_execution_started" && (e.payload.nodeId === "chk_pytest" || e.payload.nodeId === "chk_ruff"));
      const completedIndices = events
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e.kind === "node_execution_completed" && (e.payload.nodeId === "chk_pytest" || e.payload.nodeId === "chk_ruff"));
      expect(startedIndices).toHaveLength(2);
      expect(completedIndices).toHaveLength(2);
      // Second check MUST have started BEFORE the first check completed (proving true concurrency!)
      expect(startedIndices[1]!.i).toBeLessThan(completedIndices[0]!.i);
      expect(elapsedMs).toBeLessThan(1500);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it("OPT-05 & OPT-06: extracts/repairs review JSON, decouples private chat from canvas lock, hot-edits paused params, resumes sessions, persists error fingerprints, and retries failed executions", async () => {
    // 1. parseReview balanced-brace extraction with surrounding prose
    const parsedWithProse = parseReview(
      '经过仔细代码审查，结论如下：\n{"approved": true, "severity": "low", "summary": "可以放行", "issues": [{"description": "注释含 {braces}"}]}\n以上供参考。',
    );
    expect(parsedWithProse.approved).toBe(true);
    expect(parsedWithProse.issues[0]?.description).toContain("{braces}");

    const root = tempDir("simflow-opt6-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");
    initRepo(repo, { "app.py": "x = 1\n" });

    let reviewAttempt = 0;
    let failArchOnce = false;
    const codex = new MockAdapter("codex", (ctx) => {
      if (ctx.text.includes("用户私聊提问")) return "PRIVATE_REPLY_OK";
      if (failArchOnce) {
        failArchOnce = false;
        throw new Error("ValueError: singular matrix on line 42");
      }
      return "# Spec";
    });
    const agy = new MockAdapter("agy", (ctx) => {
      if (ctx.text.includes("（lead_dev）")) return "dev done";
      if (ctx.text.includes("（reviewer）")) {
        reviewAttempt += 1;
        if (reviewAttempt === 1) {
          // Pure text without JSON -> must trigger automatic 1x repair turn!
          return "代码整体不错，我觉得可以通过审查。";
        }
        return '{"approved": true, "severity": "none", "summary": "修复后通过", "issues": []}';
      }
      return "ok";
    });

    const workflow = loadTemplate();
    workflow.nodes = workflow.nodes.filter((n) => ["codex_architect", "agy_neon_dev", "agy_carbon_review"].includes(n.id));
    workflow.edges = workflow.edges.filter((e) => ["e_arch_to_dev", "e_dev_to_review"].includes(e.id));
    workflow.edges.find((e) => e.id === "e_arch_to_dev")!.breakpoint = true;

    const daemon1 = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client1 = await openRpcClient(daemon1.port, daemon1.authToken);
    let runId = "";
    let savedArchExtSession = "";
    try {
      const proj = await client1.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Opt6" });
      const run = await client1.rpc<{ id: string }>("runs/create", { projectId: proj.id, workflow });
      runId = run.id;

      // Private chat before starting MUST NOT create node_executions or lock canvas editing!
      await client1.rpc("agent/post", { runId, nodeId: "codex_architect", content: "先问个私聊问题" });
      await expect.poll(
        () => daemon1.store.listAgentTurns(runId, "codex_architect").at(-1)?.status,
        { timeout: 8_000 },
      ).toBe("done");
      expect(daemon1.store.listExecutions(runId)).toHaveLength(0);
      // Canvas topology editing is still unlocked!
      const addRes = await client1.rpc<{ ok: boolean; nodeId?: string }>("workflow/editGraph", {
        runId,
        action: "addNode",
        role: "custom",
        label: "临时节点",
      });
      expect(addRes.ok).toBe(true);
      await client1.rpc("workflow/editGraph", { runId, action: "removeNode", nodeId: addRes.nodeId });

      // Start workflow -> architect runs, pauses at breakpoint before lead_dev
      await client1.rpc("workflow/start", { runId });
      await expect.poll(() => daemon1.store.getRun(runId)?.status, { timeout: 8_000 }).toBe("paused");
      savedArchExtSession = daemon1.store.getNodeSession(runId, "codex_architect")!.external_session_id!;
      expect(savedArchExtSession).toBeTruthy();

      // Hot-editing node parameters while paused MUST succeed!
      const hotEdit = await client1.rpc<{ ok: boolean }>("workflow/editGraph", {
        runId,
        action: "editNode",
        nodeId: "agy_neon_dev",
        label: "主开发",
        timeoutSeconds: 450,
        instructions: "暂停期间热更新指令",
      });
      expect(hotEdit.ok).toBe(true);
      const updatedGraph = JSON.parse(daemon1.store.getRun(runId)!.workflow_json) as WorkflowGraphSpec;
      expect(updatedGraph.nodes.find((n) => n.id === "agy_neon_dev")?.config.timeoutSeconds).toBe(450);

      // Topology change while paused MUST still be rejected
      await expect(
        client1.rpc("workflow/editGraph", { runId, action: "addNode", role: "custom" }),
      ).rejects.toThrow();

      // Release breakpoint -> dev runs -> reviewer fails first JSON parse & recovers via single repair turn!
      const bp = daemon1.store.listPendingDecisions(runId)[0]!;
      await client1.rpc("decisions/releaseBreakpoint", { runId, decisionId: bp.id });
      await expect.poll(() => daemon1.store.getRun(runId)?.status, { timeout: 10_000 }).toBe("completed");
      expect(reviewAttempt).toBe(2);
    } finally {
      client1.close();
      await daemon1.close();
    }

    // Verify Daemon restart + external session resume + workflow/retryExecution + persisted error fingerprint!
    const codex2 = new MockAdapter("codex", () => {
      throw new Error("ValueError: singular matrix on line 99");
    });
    const agy2 = new MockAdapter("agy", () => "ok");
    const daemon2 = await startSimFlowDaemon({ dataDir, adapters: { codex: codex2, agy: agy2 } });
    const client2 = await openRpcClient(daemon2.port, daemon2.authToken);
    try {
      // Simulate failing execution in a fresh generation (gen 2), then retry the single execution -> trips persisted error fingerprint breaker!
      const proj = daemon2.store.listProjects()[0]!;
      const run2 = await client2.rpc<{ id: string }>("runs/create", { projectId: proj.id, workflow: { ...workflow, edges: workflow.edges.map((e) => ({ ...e, breakpoint: false })) } });
      // Pre-seed external session ID to verify resumeSession() is called first on startup!
      daemon2.store.bindExternalSessionId(run2.id, "codex_architect", "persisted_codex_sess_42");

      await client2.rpc("workflow/start", { runId: run2.id });
      await expect.poll(() => daemon2.store.getRun(run2.id)?.status, { timeout: 8_000 }).toBe("failed");
      expect(codex2.resumedIds).toContain("persisted_codex_sess_42");

      const failedExec = daemon2.store.listExecutions(run2.id)[0]!;
      expect(failedExec.state).toBe("failed");
      expect(JSON.parse(failedExec.result_json!).errorSignature).toBeTruthy();

      // Retry the same failed execution (keeps same generation!) -> second identical error trips stagnant circuit breaker -> paused!
      const retryRes = await client2.rpc<{ ok: boolean }>("workflow/retryExecution", {
        runId: run2.id,
        executionId: failedExec.id,
      });
      expect(retryRes.ok).toBe(true);
      await expect.poll(() => daemon2.store.getRun(run2.id)?.status, { timeout: 8_000 }).toBe("paused");
      expect(daemon2.store.getRun(run2.id)?.generation).toBe(1);
      expect(daemon2.store.getLastRunEvent(run2.id)?.kind).toBe("circuit_breaker_tripped");
    } finally {
      client2.close();
      await daemon2.close();
    }
  });
});

function writerDiamond(strategy: "all" | "any" = "all"): WorkflowGraphSpec {
  const nodes: WorkflowGraphSpec["nodes"] = [
    { id: "start", type: "control.router", role: "router", label: "start", position: { x: 0, y: 0 }, config: { routingMode: "all_matches", reuseSession: false } },
    ...["left", "right"].map(id => ({
      id, type: "agent.codex" as const, role: "lead_dev" as const, label: id,
      position: { x: 0, y: 0 }, config: { instructions: "writer-" + id, reuseSession: false },
    })),
    { id: "join", type: "control.join", role: "join", label: "join", position: { x: 0, y: 0 }, config: { joinStrategy: strategy, reuseSession: false } },
  ];
  const edges = [["start", "left"], ["start", "right"], ["left", "join"], ["right", "join"]].map(([source, target]) => ({
    id: source + "-" + target, source: source!, target: target!, kind: "forward" as const,
    sourcePort: "control" as const, targetPort: "control" as const, breakpoint: false,
  }));
  return { name: "writers", schemaVersion: "1", entryNodeId: "start", worktreeMode: "per_dev_branch", nodes, edges };
}

it("merges independent Git writers once across a breakpoint and removes only this run's worktrees", async () => {
  const dir = tempDir();
  const repo = join(dir, "repo");
  initRepo(repo, { "base.txt": "base" });
  const paths = new Set<string>();
  const adapter = new MockAdapter("codex", ({ session, text }) => {
    const name = text.includes("writer-left") ? "left" : "right";
    paths.add(session.cwd);
    writeFileSync(join(session.cwd, name), name);
    return name;
  });
  const daemon = await startSimFlowDaemon({ dataDir: join(dir, "app"), adapters: { codex: adapter, agy: adapter } });
  const client = await openRpcClient(daemon.port, daemon.authToken);
  try {
    const { id: projectId } = await client.rpc<{ id: string }>("projects/upsert", { name: "test", repoPath: repo });
    const graph = writerDiamond();
    graph.edges.find(e => e.id === "left-join")!.breakpoint = true;
    const run = await client.rpc<{ id: string; worktree_path: string }>("runs/create", { projectId, workflow: graph });
    await client.rpc("workflow/start", { runId: run.id });
    await expect.poll(() => daemon.store.listPendingDecisions(run.id).length).toBe(1);
    const bp = daemon.store.listPendingDecisions(run.id)[0]!;
    await client.rpc("decisions/releaseBreakpoint", { runId: run.id, decisionId: bp.id });
    await expect.poll(() => daemon.store.getRun(run.id)?.status).toBe("completed");
    expect(paths.size).toBe(2);
    expect(daemon.store.listExecutions(run.id).filter(e => e.node_id === "join")).toHaveLength(1);
    expect(readFileSync(join(run.worktree_path, "left"), "utf8")).toBe("left");
    expect(readFileSync(join(run.worktree_path, "right"), "utf8")).toBe("right");
    expect(existsSync(join(repo, "left"))).toBe(false);
    await client.rpc("runs/delete", { runId: run.id });
    expect(daemon.store.getRun(run.id)).toBeUndefined();
    expect(execFileSync("git", ["-C", repo, "worktree", "list"], { encoding: "utf8" })).not.toContain(run.id);
  } finally { client.close(); await daemon.close(); }
});

it.each(["any", "first_match"] as const)("settles only active branches with %s routing", async setting => {
  const store = new SimFlowStore(":memory:");
  const dir = tempDir();
  const graph = writerDiamond(setting === "any" ? "any" : "all");
  if (setting === "first_match") graph.nodes[0]!.config.routingMode = "first_match";
  const project = store.upsertProject({ name: "test", repoPath: dir });
  const run = store.createRun({ projectId: project.id, title: "test", worktreePath: dir, branchName: "test", workflow: graph });
  const engine = new WorkflowEngine(store, { runArtifactsBaseDir: () => dir, runNode: async ctx => {
    if (ctx.node.id === "right") await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: true, summary: ctx.node.id };
  } });
  try {
    expect(engine.startWorkflow(run.id).ok).toBe(true);
    await engine.runUntilBlocked(run.id);
    const joins = store.listExecutions(run.id).filter(e => e.node_id === "join");
    expect(joins).toHaveLength(1);
    expect(JSON.parse(joins[0]!.input_json).joinedEnvelopes).toHaveLength(1);
    expect(store.getRun(run.id)?.status).toBe("completed");
  } finally { await engine.flushTranscripts(); store.close(); }
});

it("rebuilds a missing transcript once and appends queued room messages in sequence", async () => {
  const store = new SimFlowStore(":memory:");
  const dir = tempDir();
  const project = store.upsertProject({ name: "test", repoPath: dir });
  const run = store.createRun({ projectId: project.id, title: "test", worktreePath: dir, branchName: "test", workflow: loadTemplate() });
  const engine = new WorkflowEngine(store, { runArtifactsBaseDir: () => dir, runNode: async () => ({ ok: true, summary: "" }) });
  try {
    for (const content of ["one", "two", "three"]) engine.postGroupMessage({ runId: run.id, sender: "user", target: "all", content });
    await engine.flushTranscripts();
    const rows = readFileSync(join(dir, "room_transcript.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(r => r.seq)).toEqual([1, 2, 3]);
  } finally { store.close(); }
});

it("serves another run's WebSocket events and bounded replay while exporting a 50 MiB snapshot", async () => {
  const root = tempDir();
  const repo = join(root, "repo");
  initRepo(repo, { "README.md": "fixture\n" });
  writeFileSync(join(repo, "asset.bin"), Buffer.alloc(50 * 1024 * 1024, 17));
  execFileSync("git", ["-C", repo, "add", "asset.bin"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "large asset"]);
  const daemon = await startSimFlowDaemon({ dataDir: join(root, "data"), adapters: {
    codex: new MockAdapter("codex", () => "ok"), agy: new MockAdapter("agy", () => "ok"),
  } });
  const client = await openRpcClient(daemon.port, daemon.authToken);
  try {
    const project = await client.rpc<{ id: string }>("projects/upsert", { name: "snapshot", repoPath: repo });
    const run = await client.rpc<{ id: string; base_sha: string; worktree_path: string }>("runs/create", { projectId: project.id });
    const other = await client.rpc<{ id: string }>("runs/create", { projectId: project.id });
    const last = daemon.store.db.transaction(() => {
      let seq = 0;
      for (let i = 0; i < 1500; i++) seq = daemon.store.appendRunEvent(other.id, "tick", { i }).seq;
      return seq;
    })();
    const samples: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const state = await client.rpc<DaemonRunState>("runs/state", { runId: other.id });
      samples.push(performance.now() - start);
      expect(state.lastEvent?.seq).toBe(last);
      expect(state).not.toHaveProperty("diff");
    }
    const page = await client.rpc<Array<{ seq: number }>>("runs/replayEvents", { runId: other.id, afterSeq: last - 300, limit: 201 });
    expect(page.map(e => e.seq)).toEqual(Array.from({ length: 201 }, (_, i) => last - 299 + i));

    const manager = new WorktreeManager(daemon.store, join(root, "worktrees"));
    let snapshotReady = false;
    const snapshot = manager.exportReadOnlySnapshotAsync(run.worktree_path, run.base_sha, join(root, "snapshot")).finally(() => {
      snapshotReady = true;
    });
    const events: string[] = [];
    client.socket.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (!snapshotReady && msg.runId === other.id && msg.type === "run_event") events.push(msg.kind);
    });
    let replies = 0;
    try {
      await client.rpc("room/post", { runId: other.id, content: "快照导出中的消息", clarify: false });
      while (!snapshotReady) {
        await client.rpc("runs/state", { runId: other.id });
        if (!snapshotReady) replies++;
      }
    } finally {
      await snapshot;
    }
    expect(existsSync(join(root, "snapshot", "asset.bin"))).toBe(true);
    expect(events).toContain("room_message");
    expect(replies).toBeGreaterThan(0);
    const sorted = samples.toSorted((a, b) => a - b);
    console.info(`1500-event runs/state (25 WS calls): p50=${sorted[12]!.toFixed(2)} ms, p95=${sorted[23]!.toFixed(2)} ms; ${replies} replies during export`);
  } finally { client.close(); await daemon.close(); }
});

it("preserves literal UTF-8 filenames in diffs and includes filtered files in merge impact", async () => {
  const root = tempDir();
  const repo = join(root, "repo");
  const base = initRepo(repo, { "old.txt": "same contents\n" });
  const file = "控制器 [1].py";
  execFileSync("git", ["-C", repo, "switch", "-qc", "source"]);
  execFileSync("git", ["-C", repo, "mv", "old.txt", file]);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "rename and lock"]);
  const source = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", repo, "switch", "-q", "main"]);
  const store = new SimFlowStore(join(root, "db"));
  try {
    const manager = new WorktreeManager(store, join(root, "worktrees"));
    const diff = await manager.getStructuredDiff({ worktreePath: repo, fromSha: base, toSha: source, filePath: file });
    expect(diff.files.map(f => [f.path, f.status])).toEqual([[file, "R"]]);
    expect(diff.patch).toContain("rename from old.txt");
    const capped = await manager.getStructuredDiff({ worktreePath: repo, fromSha: base, toSha: source, maxBytes: 25 });
    expect(capped.truncated).toBe(true);
    const preview = await manager.previewMerge({ repoPath: repo, targetSha: source });
    expect(preview.affectedFiles.map(f => f.path)).toEqual(expect.arrayContaining([file, "package-lock.json"]));
  } finally { store.close(); }
});

it("reuses the discussion worktree across five commits and prunes only unprotected snapshots and videos", async () => {
  const root = tempDir();
  const repo = join(root, "repo");
  initRepo(repo, { "value": "start" });
  const dataDir = join(root, "data");
  const daemon = await startSimFlowDaemon({ dataDir, adapters: {
    codex: new MockAdapter("codex", () => "ok"), agy: new MockAdapter("agy", () => "ok"),
  } });
  const client = await openRpcClient(daemon.port, daemon.authToken);
  try {
    const project = await client.rpc<{ id: string }>("projects/upsert", { name: "retention", repoPath: repo });
    const run = await client.rpc<{ id: string; worktree_path: string }>("runs/create", { projectId: project.id });
    const manager = new WorktreeManager(daemon.store, join(dataDir, "worktrees"));
    const artifacts = join(repo, ".simflow", "runs", run.id);
    const paths = new Set<string>();
    const snaps: string[] = [];
    const movies: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration++) {
      writeFileSync(join(run.worktree_path, "value"), String(iteration));
      execFileSync("git", ["-C", run.worktree_path, "commit", "-qam", String(iteration)]);
      const sha = await manager.getHeadSha(run.worktree_path);
      const discussion = await manager.discussionWorktree(run.id, run.worktree_path);
      expect(await manager.getHeadSha(discussion)).toBe(sha);
      paths.add(discussion);
      snaps.push(await manager.exportRunSnapshot(run.worktree_path, artifacts, sha));
      const video = join(artifacts, `attempt-${iteration}.mp4`);
      const seedVideo = join(artifacts, `seed-${iteration}.mp4`);
      writeFileSync(video, "video");
      writeFileSync(seedVideo, "seed");
      movies.push(video, seedVideo);
      daemon.store.recordSimIteration({
        runId: run.id, generation: 1, iteration, attempt: 1, commitSha: sha,
        runnerStatus: "completed", reportStatus: "valid", passed: true, exploded: false,
        primaryMetricName: "traj_rmse_m", primaryMetricValue: iteration, videoPath: video,
        manifest: { eligible: true, seedBatch: { seeds: [{ video: seedVideo }] } },
      });
    }
    expect(paths.size).toBe(1);
    const result = await client.rpc<{ removedSnapshots: number; removedVideos: number; reclaimedBytes: number }>(
      "runs/pruneArtifacts", { runId: run.id, keepSnapshots: 2 });
    expect(result).toMatchObject({ removedSnapshots: 2, removedVideos: 8, reclaimedBytes: 38 });
    expect(snaps.map(p => existsSync(p))).toEqual([true, false, false, true, true]);
    expect(movies.filter(p => existsSync(p))).toEqual(movies.slice(0, 2));
    const rows = daemon.store.listSimIterations(run.id);
    expect(JSON.parse(rows[1]!.manifest_json).seedBatch.seeds[0].video).toBeNull();
    await client.rpc("runs/delete", { runId: run.id });
    expect(execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" })).not.toContain(run.id);
    expect(existsSync(artifacts)).toBe(false);
  } finally { client.close(); await daemon.close(); }
});
