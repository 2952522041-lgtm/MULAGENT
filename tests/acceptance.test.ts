import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { SimFlowStore } from "@simflow/db";
import {
  AgyAcpAdapter,
  CodexAppServerAdapter,
  evaluateToolPolicy,
  parseAgyModelsOutput,
} from "@simflow/adapters";
import {
  checkPatienceEarlyStop,
  computeErrorSignature,
  detectStagnantError,
  evaluateSafeCondition,
  migrateLegacyExpression,
  validateWorkflowGraph,
  WorkflowEngine,
} from "@simflow/engine";
import { WorktreeManager } from "@simflow/worktree";
import type { UnifiedAgentEvent, WorkflowGraphSpec } from "@simflow/protocol";

const tmpDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function createDefaultWorkflow(opts: { breakpointOnSpec?: boolean; maxIterations?: number } = {}): WorkflowGraphSpec {
  return {
    schemaVersion: "1.0",
    name: "MuJoCo Test Loop",
    entryNodeId: "codex_architect",
    worktreeMode: "shared_run_with_locks",
    nodes: [
      {
        id: "codex_architect",
        type: "agent.codex",
        role: "architect",
        label: "Codex Architect",
        position: { x: 0, y: 0 },
        config: { model: "gpt-6.2-astra-max", reasoningEffort: "high", reuseSession: true },
      },
      {
        id: "agy_neon_dev",
        type: "agent.agy",
        role: "lead_dev",
        label: "AGY Neon Dev",
        position: { x: 0, y: 150 },
        config: { model: "neon-extra-high", reasoningEffort: "xhigh", mode: "accept-edits", reuseSession: true },
      },
      {
        id: "agy_carbon_review",
        type: "agent.agy",
        role: "reviewer",
        label: "AGY Carbon Review",
        position: { x: 250, y: 150 },
        config: {
          model: "carbon-high",
          reasoningEffort: "high",
          mode: "plan",
          maxReviewRetries: 2,
          reuseSession: true,
        },
      },
      {
        id: "mujoco_sim",
        type: "sim.mujoco",
        role: "sim",
        label: "MuJoCo Sim",
        position: { x: 120, y: 300 },
        config: { reuseSession: false },
      },
      {
        id: "convergence_gate",
        type: "control.loop_gate",
        role: "gate",
        label: "Loop Gate",
        position: { x: 120, y: 450 },
        config: {
          maxIterations: opts.maxIterations ?? 5,
          primaryMetric: "traj_rmse_m",
          passExpression: "report.exploded == false && report.metrics.traj_rmse_m < 0.015",
          reuseSession: false,
        },
      },
    ],
    edges: [
      {
        id: "e_arch_dev",
        kind: "forward",
        source: "codex_architect",
        sourcePort: "spec",
        target: "agy_neon_dev",
        targetPort: "spec",
        breakpoint: opts.breakpointOnSpec ?? false,
      },
      {
        id: "e_dev_rev",
        kind: "forward",
        source: "agy_neon_dev",
        sourcePort: "worktree",
        target: "agy_carbon_review",
        targetPort: "worktree",
        breakpoint: false,
      },
      {
        id: "e_rev_retry",
        kind: "review_retry",
        source: "agy_carbon_review",
        sourcePort: "review",
        target: "agy_neon_dev",
        targetPort: "review",
        condition: "review.approved == false",
        breakpoint: false,
      },
      {
        id: "e_rev_pass",
        kind: "forward",
        source: "agy_carbon_review",
        sourcePort: "worktree",
        target: "mujoco_sim",
        targetPort: "worktree",
        condition: "review.approved == true",
        breakpoint: false,
      },
      {
        id: "e_sim_gate",
        kind: "forward",
        source: "mujoco_sim",
        sourcePort: "sim_report",
        target: "convergence_gate",
        targetPort: "sim_report",
        breakpoint: false,
      },
      {
        id: "e_gate_fb",
        kind: "iteration_feedback",
        source: "convergence_gate",
        sourcePort: "sim_report",
        target: "codex_architect",
        targetPort: "sim_report",
        condition: "gate.passed == false",
        breakpoint: false,
        isFeedbackEdge: true,
      },
    ],
  };
}

describe("§10 Acceptance Test Suite", () => {
  it("1. Group chat two-phase cursor sync, lost receipt reconciliation, and deferred requirements (§4.1, §4.2)", async () => {
    const dir = makeTempDir("simflow-room-");
    const store = new SimFlowStore(join(dir, "test.db"));
    const proj = store.upsertProject({ name: "demo", repoPath: dir });
    const run = store.createRun({
      projectId: proj.id,
      title: "Clarification Test",
      worktreePath: dir,
      branchName: "simflow/r1",
      workflow: createDefaultWorkflow(),
    });

    let simulateAckLost = true;
    const engine = new WorkflowEngine(store, {
      runArtifactsBaseDir: () => join(dir, "artifacts"),
      runNode: async () => ({ ok: true, summary: "ok" }),
      runClarification: async ({ node }) => {
        if (node.id === "agy_neon_dev" && simulateAckLost) {
          return { ok: true, text: "lost", ackLost: true };
        }
        return { ok: true, externalTurnId: `ext_${node.id}`, text: `Question from ${node.id}` };
      },
    });

    // Post 2 group requirements
    engine.postGroupMessage({ runId: run.id, sender: "user", target: "all", content: "Requirement 1: APF avoidance" });
    engine.postGroupMessage({ runId: run.id, sender: "user", target: "all", content: "Requirement 2: 50Hz ESP32" });

    // Trigger clarification: Codex succeeds, Neon loses receipt
    await engine.runClarificationRound(run.id, "all");

    const codexSess = store.getNodeSession(run.id, "codex_architect")!;
    const neonSess = store.getNodeSession(run.id, "agy_neon_dev")!;
    expect(codexSess.last_synced_room_seq).toBe(2);
    // Neon receipt lost -> cursor MUST NOT advance!
    expect(neonSess.last_synced_room_seq).toBe(0);
    const neonTurns = store.listAgentTurns(run.id, "agy_neon_dev");
    expect(neonTurns[0]?.status).toBe("interrupted");

    // Reconcile & retry Neon -> now cursor advances cleanly including the other two replies
    simulateAckLost = false;
    await engine.runClarificationRound(run.id, "neon");
    expect(store.getNodeSession(run.id, "agy_neon_dev")!.last_synced_room_seq).toBe(4);

    // Deferred requirement during active run freezes current-round ceiling
    store.updateRunStatus(run.id, "running");
    const deferredMsg = engine.postGroupMessage({
      runId: run.id,
      sender: "user",
      target: "all",
      content: "Next round idea: add wind disturbance",
      steeringMode: "defer_next_iteration",
    });
    const prep = store.prepareAgentTurnWithRoomDelta({
      runId: run.id,
      nodeId: "codex_architect",
      iteration: 1,
      promptSummary: "iter 1 work",
    });
    expect(prep.toSeq).toBe(deferredMsg.seq - 1);
    expect(prep.deltaMessages.some((m) => m.id === deferredMsg.id)).toBe(false);

    store.close();
  });

  it("2. Cyclic loop: 2 review_retry loops -> approve -> deduped completion -> feedback to iter 2 with reset review count (§5.2)", async () => {
    const dir = makeTempDir("simflow-loop-");
    const store = new SimFlowStore(join(dir, "test.db"));
    const proj = store.upsertProject({ name: "demo", repoPath: dir });
    const wf = createDefaultWorkflow({ maxIterations: 3 });
    expect(validateWorkflowGraph(wf).ok).toBe(true);

    const run = store.createRun({
      projectId: proj.id,
      title: "Loop Test",
      worktreePath: dir,
      branchName: "simflow/r2",
      workflow: wf,
      maxIterations: 3,
    });

    let reviewCallsInIter1 = 0;
    let simCalls = 0;
    const visited: string[] = [];

    const engine = new WorkflowEngine(store, {
      runArtifactsBaseDir: () => join(dir, "artifacts"),
      runNode: async ({ node, execution }) => {
        visited.push(`${node.id}@iter${execution.iteration}:rev${execution.review_attempt}`);
        if (node.id === "codex_architect") {
          return { ok: true, summary: `Spec v${execution.iteration}`, specContent: `# Spec v${execution.iteration}` };
        }
        if (node.id === "agy_neon_dev") {
          return { ok: true, summary: "Implemented controller", commitSha: `sha_i${execution.iteration}_r${execution.review_attempt}` };
        }
        if (node.id === "agy_carbon_review") {
          if (execution.iteration === 1) {
            reviewCallsInIter1 += 1;
            if (reviewCallsInIter1 <= 2) {
              return {
                ok: true,
                summary: `Rejected attempt ${reviewCallsInIter1}`,
                review: { approved: false, severity: "medium", summary: "Fix units", issues: [] },
              };
            }
          }
          return {
            ok: true,
            summary: "Approved",
            review: { approved: true, severity: "none", summary: "LGTM", issues: [] },
          };
        }
        if (node.id === "mujoco_sim") {
          simCalls += 1;
          // Iter 1: 0.0184 (fail < 0.015), Iter 2: 0.0149 (pass!)
          const rmse = execution.iteration === 1 ? 0.0184 : 0.0149;
          return {
            ok: true,
            summary: `RMSE=${rmse}`,
            runnerStatus: "completed",
            reportStatus: "valid",
            report: {
              status: "completed",
              exploded: false,
              metrics: { traj_rmse_m: rmse },
              checks: [],
              artifacts: { plots: [], keyframes: [] },
            },
          };
        }
        return { ok: true, summary: "Gate evaluated" };
      },
    });

    expect(engine.startWorkflow(run.id).ok).toBe(true);
    await engine.runUntilBlocked(run.id, 30);

    // Check iter 1 had 2 review retries (rev0, rev1, rev2) and iter 2 reset review_attempt to 0
    expect(visited).toContain("agy_neon_dev@iter1:rev0");
    expect(visited).toContain("agy_neon_dev@iter1:rev1");
    expect(visited).toContain("agy_neon_dev@iter1:rev2");
    expect(visited).toContain("codex_architect@iter2:rev0");
    expect(visited).toContain("agy_neon_dev@iter2:rev0");
    expect(simCalls).toBe(2);

    // Final run status must be awaiting_merge (not silent auto-merge!)
    expect(store.getRun(run.id)!.status).toBe("awaiting_merge");
    expect(store.getRun(run.id)!.best_iteration).toBe(2);

    // Verify activation_key deduplication: re-enqueueing an already executed key creates nothing
    const existingExec = store.listExecutions(run.id)[0]!;
    const dup = store.enqueueNodeExecution({
      runId: run.id,
      activationKey: existingExec.activation_key,
      nodeId: existingExec.node_id,
      iteration: existingExec.iteration,
      generation: existingExec.generation,
      inputPayload: {},
    });
    expect(dup.created).toBe(false);

    store.close();
  });

  it("3. Breakpoint double-click idempotency, expired lease safety, and non-destructive rollback (§3.2, §8.1)", async () => {
    const dir = makeTempDir("simflow-wt-");
    const repoDir = join(dir, "repo");
    const wtBase = join(dir, "worktrees");
    execFileSync("git", ["init", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@simflow.local"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "SimFlow Test"]);
    writeFileSync(join(repoDir, "ctrl.py"), "k = 1.0\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);

    const store = new SimFlowStore(join(dir, "test.db"));
    const proj = store.upsertProject({ name: "robot", repoPath: repoDir });
    const wtMgr = new WorktreeManager(store, wtBase);
    const provisioned = await wtMgr.provisionRunWorktree({ repoPath: repoDir, runId: "run_bp" });

    const run = store.createRun({
      id: "run_bp",
      projectId: proj.id,
      title: "BP & Lease",
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.branchName,
      workflow: createDefaultWorkflow({ breakpointOnSpec: true }),
    });

    const engine = new WorkflowEngine(store, {
      runArtifactsBaseDir: () => join(dir, "artifacts"),
      runNode: async ({ node }) => ({ ok: true, summary: `${node.id} done`, specContent: "# Spec" }),
    });

    // Run stops at breakpoint between Codex and Neon
    engine.startWorkflow(run.id);
    await engine.runUntilBlocked(run.id, 10);
    expect(store.getRun(run.id)!.status).toBe("paused");
    const pending = store.listPendingDecisions(run.id);
    expect(pending).toHaveLength(1);

    // Double-click release breakpoint: strictly single winner!
    const first = engine.releaseBreakpoint(pending[0]!.id);
    const second = engine.releaseBreakpoint(pending[0]!.id);
    expect(first.released).toBe(true);
    expect(second.released).toBe(false);

    // Worktree lease expiry test: never steal while old writer not confirmed exited!
    const execA = store.listExecutions(run.id)[0]!.id;
    const execB = first.executionId!;
    const leaseA = await wtMgr.acquireLease({ worktreePath: provisioned.worktreePath, executionId: execA, ttlMs: -10 });
    expect(leaseA.ok).toBe(true);

    const deniedSteal = await wtMgr.acquireLease({
      worktreePath: provisioned.worktreePath,
      executionId: execB,
      confirmOldWriterExited: async () => false,
    });
    expect(deniedSteal.ok).toBe(false);

    const allowedSteal = await wtMgr.acquireLease({
      worktreePath: provisioned.worktreePath,
      executionId: execB,
      confirmOldWriterExited: async () => true,
    });
    expect(allowedSteal.ok).toBe(true);
    if (allowedSteal.ok) {
      expect(allowedSteal.fencingToken).toBe(2);
      // Commit snapshot in external worktree
      writeFileSync(join(provisioned.worktreePath, "ctrl.py"), "k = 2.0\n");
      const snap = await wtMgr.commitSnapshot({
        worktreePath: provisioned.worktreePath,
        executionId: execB,
        fencingToken: allowedSteal.fencingToken,
        message: "simflow(iter-1/neon): tune k=2",
      });
      expect(snap.emptyDiff).toBe(false);

      // Leave uncommitted edits in original worktree, then restore historical baseSha non-destructively
      writeFileSync(join(provisioned.worktreePath, "ctrl.py"), "k = 999.0 # unsaved draft\n");
      const candidate = await wtMgr.createCandidateFromSha({
        repoPath: repoDir,
        sourceRunId: run.id,
        targetSha: provisioned.baseSha,
        candidateLabel: "rollback-init",
      });
      expect(readFileSync(join(candidate.worktreePath, "ctrl.py"), "utf8")).toBe("k = 1.0\n");
      expect(readFileSync(join(provisioned.worktreePath, "ctrl.py"), "utf8")).toContain("unsaved draft");
    }

    store.close();
  });

  it("4. Safe AST boundary values (0.0184, 0.0150, 0.0149), bad reports, and exhausted status (§5.2, §6.2)", async () => {
    const expr = "report.exploded == false && report.metrics.traj_rmse_m < 0.015";
    expect(evaluateSafeCondition(expr, { report: { exploded: false, metrics: { traj_rmse_m: 0.0184 } } })).toEqual({
      ok: true,
      value: false,
    });
    expect(evaluateSafeCondition(expr, { report: { exploded: false, metrics: { traj_rmse_m: 0.015 } } })).toEqual({
      ok: true,
      value: false,
    });
    expect(evaluateSafeCondition(expr, { report: { exploded: false, metrics: { traj_rmse_m: 0.0149 } } })).toEqual({
      ok: true,
      value: true,
    });
    // Exploded must fail even with tiny RMSE
    expect(evaluateSafeCondition(expr, { report: { exploded: true, metrics: { traj_rmse_m: 0.001 } } })).toEqual({
      ok: true,
      value: false,
    });
    // Missing or null metric MUST error instead of coercing to 0!
    const nullRes = evaluateSafeCondition(expr, { report: { exploded: false, metrics: { traj_rmse_m: null } } });
    expect(nullRes.ok).toBe(false);
    // Legacy migration
    expect(migrateLegacyExpression("metrics.exploded == false && metrics.traj_rmse_m < 0.015")).toBe(expr);

    // Exhausted status after hitting maxIterations = 2 without converging
    const dir = makeTempDir("simflow-exhaust-");
    const store = new SimFlowStore(join(dir, "test.db"));
    const proj = store.upsertProject({ name: "demo", repoPath: dir });
    const run = store.createRun({
      projectId: proj.id,
      title: "Exhausted Test",
      worktreePath: dir,
      branchName: "simflow/ex",
      workflow: createDefaultWorkflow({ maxIterations: 2 }),
      maxIterations: 2,
    });

    const engine = new WorkflowEngine(store, {
      runArtifactsBaseDir: () => join(dir, "artifacts"),
      runNode: async ({ node, execution }) => {
        if (node.id === "agy_carbon_review") {
          return { ok: true, summary: "ok", review: { approved: true, severity: "none", summary: "ok", issues: [] } };
        }
        if (node.id === "mujoco_sim") {
          const rmse = execution.iteration === 1 ? 0.03 : 0.02;
          return {
            ok: true,
            summary: `RMSE=${rmse}`,
            runnerStatus: "completed",
            reportStatus: "valid",
            report: { status: "completed", exploded: false, metrics: { traj_rmse_m: rmse }, checks: [], artifacts: { plots: [], keyframes: [] } },
          };
        }
        return { ok: true, summary: "done" };
      },
    });

    engine.startWorkflow(run.id);
    await engine.runUntilBlocked(run.id, 30);
    expect(store.getRun(run.id)!.status).toBe("exhausted");
    expect(store.getRun(run.id)!.best_iteration).toBe(2);
    store.close();
  });

  it("5. PolicyEngine hard boundaries, error-signature & patience circuit breakers (§3.1, §5.3)", () => {
    const dir = makeTempDir("simflow-policy-");
    const wt = join(dir, "wt");
    const art = join(dir, "artifacts");

    // Architect cannot write business source files, CAN write specs/
    const denySrc = evaluateToolPolicy(
      { role: "architect", nodeId: "codex", worktreeRoot: wt, runArtifactsDir: art, writeScope: ["specs/**"] },
      { kind: "write_file", targetPath: join(wt, "src/smc.py") }
    );
    expect(denySrc.decision).toBe("AUTO_DENY_WITH_FEEDBACK");

    const allowSpec = evaluateToolPolicy(
      { role: "architect", nodeId: "codex", worktreeRoot: wt, runArtifactsDir: art, writeScope: ["specs/**"] },
      { kind: "write_file", targetPath: join(art, "specs/spec_v1.md") }
    );
    expect(allowSpec.decision).toBe("AUTO_ALLOW");

    // Reviewer in plan mode is strictly read-only
    const denyRev = evaluateToolPolicy(
      { role: "reviewer", nodeId: "carbon", mode: "plan", worktreeRoot: wt, runArtifactsDir: art },
      { kind: "write_file", targetPath: join(wt, "src/smc.py") }
    );
    expect(denyRev.decision).toBe("AUTO_DENY_WITH_FEEDBACK");

    // Error signature normalizes timestamps/paths/line numbers
    const s1 = computeErrorSignature("2026-11-26T03:00:01Z File /tmp/a/foo.py, line 42\nValueError: singular matrix");
    const s2 = computeErrorSignature("2026-11-26T03:05:19Z File /tmp/b/foo.py, line 88\nValueError: singular matrix");
    expect(s1).toBe(s2);
    expect(detectStagnantError([s1], s2, 2)).toBe(true);

    // Patience early stopping
    const early = checkPatienceEarlyStop(
      [
        { iteration: 1, value: 0.05 },
        { iteration: 2, value: 0.0498 },
        { iteration: 3, value: 0.0496 },
      ],
      { patience: 2, minImprovementRatio: 0.02 }
    );
    expect(early.shouldStop).toBe(true);
    expect(early.bestIteration).toBe(1);
  });

  it("6. Protocol fixture replay for Codex & AGY adapters + agy models parser (§2.3, §2.4)", () => {
    const codexEvents: UnifiedAgentEvent[] = [];
    const codex = new CodexAppServerAdapter();
    codex.onEvent((e) => codexEvents.push(e));
    codex.handleNotification("turn/started", { threadId: "thr_1", turn: { id: "t_1" } }, 1);
    codex.handleNotification("item/agentMessage/delta", { threadId: "thr_1", turnId: "t_1", delta: "Hello " }, 1);
    codex.handleNotification("item/agentMessage/delta", { threadId: "thr_1", turnId: "t_1", delta: "Astra" }, 1);
    codex.handleNotification("thread/tokenUsage/updated", { threadId: "thr_1", turnId: "t_1",
      tokenUsage: { total: { inputTokens: 110, outputTokens: 53 }, last: { inputTokens: 10, outputTokens: 3 } } }, 1);
    codex.handleNotification("thread/tokenUsage/updated", { threadId: "thr_1", turnId: "t_1",
      tokenUsage: { total: { inputTokens: 117, outputTokens: 55 }, last: { inputTokens: 7, outputTokens: 2 } } }, 1);
    codex.handleNotification("turn/completed", { threadId: "thr_1", turnId: "t_1" }, 1);

    const completeEv = codexEvents.find((e) => e.type === "turn_complete");
    expect(completeEv).toMatchObject({ usage: { inputTokens: 17, outputTokens: 5 } });
    expect(completeEv?.type === "turn_complete" ? completeEv.finalText : "").toBe("Hello Astra");

    const agyEvents: UnifiedAgentEvent[] = [];
    const agy = new AgyAcpAdapter();
    agy.onEvent((e) => agyEvents.push(e));
    agy.handleNotification(
      "session/update",
      { sessionId: "s_1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Neon ready" } } },
      1
    );
    expect(agyEvents.some((e) => e.type === "text_delta" && e.text === "Neon ready")).toBe(true);

    const parsedModels = parseAgyModelsOutput("neon-extra-high  Neon Extra High\ncarbon-high  Carbon High\n");
    expect(parsedModels).toHaveLength(2);
    expect(parsedModels[0]?.supportedEfforts).toEqual([]);
  });
});
