import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeAdapter, SessionCreateOpts, TurnInput } from "@simflow/adapters";
import { startSimFlowDaemon, type DaemonRunState } from "@simflow/daemon";
import { SimFlowStore } from "@simflow/db";
import {
  buildSimConvergenceSummary,
  checkPatienceEarlyStop,
  selectBestSimCandidate,
  WorkflowEngine,
} from "@simflow/engine";
import {
  inferMetricDirection,
  type ApprovalDecision,
  type ModelDescriptor,
  type UnifiedAgentEvent,
  type WorkflowGraphSpec,
} from "@simflow/protocol";

const dirs: string[] = [];
function tempDir(prefix = "simflow-phase-a-"): string {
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

function loadTemplate(): WorkflowGraphSpec {
  return JSON.parse(readFileSync("templates/workflows/mujoco-dual-agent-loop.simflow.json", "utf8"));
}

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

interface CapturedTurn {
  sessionId: string;
  session: SessionCreateOpts;
  text: string;
  images?: string[];
  model?: string;
}

class RecordingAdapter implements AgentRuntimeAdapter {
  public connectionEpoch = 1;
  private listeners = new Set<(ev: UnifiedAgentEvent) => void>();
  private sessions = new Map<string, SessionCreateOpts>();
  private seq = 0;
  public turns: CapturedTurn[] = [];

  constructor(
    public readonly runtime: "codex" | "agy",
    private readonly models: ModelDescriptor[],
    private readonly handler: (ctx: CapturedTurn) => string | Promise<string>,
  ) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async listModels(): Promise<ModelDescriptor[]> {
    return this.models;
  }
  async createSession(opts: SessionCreateOpts): Promise<string> {
    const id = `${this.runtime}_sess_${++this.seq}`;
    this.sessions.set(id, opts);
    return id;
  }
  async resumeSession(sessionId: string, opts?: { cwd?: string }): Promise<void> {
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, { cwd: opts?.cwd ?? process.cwd(), sandboxMode: "danger-full-access", mode: "auto" });
    }
  }
  async updateSessionModel(): Promise<void> {}
  async cancelTurn(): Promise<void> {}
  async respondApproval(_approvalId: string, _decision: ApprovalDecision): Promise<void> {}
  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sendTurn(sessionId: string, input: TurnInput): Promise<string> {
    const turnId = `${this.runtime}_turn_${++this.seq}`;
    const session = this.sessions.get(sessionId)!;
    const record: CapturedTurn = {
      sessionId,
      session,
      text: input.text,
      images: input.images ? [...input.images] : undefined,
      model: input.model,
    };
    this.turns.push(record);
    queueMicrotask(async () => {
      for (const fn of this.listeners) fn({ type: "turn_started", runtime: this.runtime, sessionId, turnId });
      try {
        const finalText = await this.handler(record);
        for (const fn of this.listeners) {
          fn({ type: "turn_complete", runtime: this.runtime, sessionId, turnId, finalText });
        }
      } catch (err) {
        for (const fn of this.listeners) {
          fn({
            type: "error",
            runtime: this.runtime,
            connectionEpoch: this.connectionEpoch,
            sessionId,
            turnId,
            code: "TURN_ENDED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: false,
          });
        }
      }
    });
    return turnId;
  }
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
  return { rpc, close: () => socket.close() };
}

describe("Phase A acceptance: OPT-05, OPT-01, OPT-02 candidate recovery", () => {
  it("supports minimize & maximize directions for best selection, convergence trend, and divergence/stagnation early stop", () => {
    expect(inferMetricDirection("traj_rmse_m")).toBe("minimize");
    expect(inferMetricDirection("pass_rate")).toBe("maximize");
    expect(inferMetricDirection("success_rate")).toBe("maximize");
    expect(inferMetricDirection("episode_reward")).toBe("maximize");
    expect(inferMetricDirection("eval_score")).toBe("maximize");
    expect(inferMetricDirection("realtime_factor")).toBe("maximize");
    expect(inferMetricDirection("custom_metric", "maximize")).toBe("maximize");
    expect(inferMetricDirection("pass_rate", "minimize")).toBe("minimize");

    // Minimize: 0.08 -> 0.05 improves
    const minStop = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "s1", value: 0.08 },
        { iteration: 2, simIterationId: "s2", value: 0.05 },
      ],
      { direction: "minimize", patience: 2 },
    );
    expect(minStop.shouldStop).toBe(false);
    expect(minStop.bestSimIterationId).toBe("s2");

    // Maximize: 0.5 -> 0.8 improves
    const maxImprove = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "m1", value: 0.5 },
        { iteration: 2, simIterationId: "m2", value: 0.8 },
      ],
      { direction: "maximize", patience: 2 },
    );
    expect(maxImprove.shouldStop).toBe(false);
    expect(maxImprove.bestSimIterationId).toBe("m2");

    // Maximize divergence: 0.9 -> 0.3 drops > 50% and triggers early stop
    const maxDiverge = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "d1", value: 0.9 },
        { iteration: 2, simIterationId: "d2", value: 0.3 },
      ],
      { direction: "maximize", patience: 2, divergenceRatio: 0.5 },
    );
    expect(maxDiverge.shouldStop).toBe(true);
    expect(maxDiverge.bestSimIterationId).toBe("d1");

    // Historical window does NOT re-trigger after acknowledgment; stagnation re-accumulates while real divergence stops
    const stagnantAt3 = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "a1", value: 0.08 },
        { iteration: 2, simIterationId: "a2", value: 0.0795 },
        { iteration: 3, simIterationId: "a3", value: 0.0792 },
      ],
      { direction: "minimize", patience: 2, minImprovementRatio: 0.02 },
    );
    expect(stagnantAt3.shouldStop).toBe(true);

    // Round 4 improves clearly -> shouldStop is false even without ack, and with ack
    const improvedAt4 = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "a1", value: 0.08 },
        { iteration: 2, simIterationId: "a2", value: 0.0795 },
        { iteration: 3, simIterationId: "a3", value: 0.0792 },
        { iteration: 4, simIterationId: "a4", value: 0.04 },
      ],
      { direction: "minimize", patience: 2, minImprovementRatio: 0.02, acknowledgedCount: 3, acknowledgedSimIterationId: "a3" },
    );
    expect(improvedAt4.shouldStop).toBe(false);
    expect(improvedAt4.bestSimIterationId).toBe("a4");

    // Round 4 stays stagnant after ack -> staleCount restarts at 1 (< patience 2), does NOT immediately re-pause
    const firstStaleAfterAck = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "a1", value: 0.08 },
        { iteration: 2, simIterationId: "a2", value: 0.0795 },
        { iteration: 3, simIterationId: "a3", value: 0.0792 },
        { iteration: 4, simIterationId: "a4", value: 0.0791 },
      ],
      { direction: "minimize", patience: 2, minImprovementRatio: 0.02, acknowledgedCount: 3, acknowledgedSimIterationId: "a3" },
    );
    expect(firstStaleAfterAck.shouldStop).toBe(false);

    // Round 4 diverges sharply after ack -> still stops immediately against historical baseline
    const divergedAfterAck = checkPatienceEarlyStop(
      [
        { iteration: 1, simIterationId: "a1", value: 0.08 },
        { iteration: 2, simIterationId: "a2", value: 0.0795 },
        { iteration: 3, simIterationId: "a3", value: 0.0792 },
        { iteration: 4, simIterationId: "a4", value: 0.14 },
      ],
      { direction: "minimize", patience: 2, minImprovementRatio: 0.02, acknowledgedCount: 3, acknowledgedSimIterationId: "a3" },
    );
    expect(divergedAfterAck.shouldStop).toBe(true);

    // Maximize convergence summary points best candidate to 0.8
    const store = new SimFlowStore(":memory:");
    try {
      const proj = store.upsertProject({ name: "max", repoPath: "/tmp/max" });
      const run = store.createRun({
        projectId: proj.id,
        title: "Maximize",
        worktreePath: "/tmp/max",
        branchName: "simflow/max",
        workflow: loadTemplate(),
      });
      const r1 = store.recordSimIteration({
        runId: run.id,
        generation: 1,
        iteration: 1,
        attempt: 1,
        commitSha: "1".repeat(40),
        manifest: { eligible: true },
        runnerStatus: "completed",
        reportStatus: "valid",
        passed: false,
        exploded: false,
        primaryMetricName: "pass_rate",
        primaryMetricValue: 0.5,
      });
      const r2 = store.recordSimIteration({
        runId: run.id,
        generation: 1,
        iteration: 2,
        attempt: 1,
        commitSha: "2".repeat(40),
        manifest: { eligible: true },
        runnerStatus: "completed",
        reportStatus: "valid",
        passed: false,
        exploded: false,
        primaryMetricName: "pass_rate",
        primaryMetricValue: 0.8,
      });
      const rows = store.listSimIterations(run.id);
      const best = selectBestSimCandidate(rows, 1, "pass_rate", "maximize");
      expect(best?.simIterationId).toBe(r2.id);
      const summary = buildSimConvergenceSummary({
        rows,
        generation: 1,
        primaryMetric: "pass_rate",
        direction: "maximize",
        triggerSimIterationId: r2.id,
      });
      expect(summary.trend).toBe("improving");
      expect(summary.bestCandidate?.simIterationId).toBe(r2.id);
      expect(summary.markdown).toContain("maximize");
      expect(summary.markdown).toContain(r1.commit_sha);
      expect(summary.markdown).toContain(r2.commit_sha);
    } finally {
      store.close();
    }
  });

  it("releases round two once after restart, carries round one's evidence, and delivers at the cap", async () => {
    const root = tempDir("simflow-e2e-a-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");

    // Eval script reads controller version from gain.txt, writes eval_summary.png + 5 keyframes + metrics.json
    const evalScript = `
import json, os, pathlib, sys
out = pathlib.Path(sys.argv[sys.argv.index("--out-dir") + 1])
out.mkdir(parents=True, exist_ok=True)
(out / "plots").mkdir(exist_ok=True)
(out / "keyframes").mkdir(exist_ok=True)
stage = int(pathlib.Path("gain.txt").read_text().strip())
rmse = 0.0800 if stage == 1 else None
# Minimal PNG bytes header
png = b"\\x89PNG\\r\\n\\x1a\\n" + f"stage-{stage}".encode()
plot_path = out / "plots" / "eval_summary.png"
plot_path.write_bytes(png)
kfs = []
for idx in range(1, 6):
    p = out / "keyframes" / f"kf_{stage}_{idx}.png"
    p.write_bytes(png)
    kfs.append(f"keyframes/kf_{stage}_{idx}.png")
report = {
    "status": "completed" if stage == 1 else "timeout",
    "exploded": False,
    "metrics": {"traj_rmse_m": rmse},
    "checks": [{"name": "finite", "passed": True}],
    "artifacts": {
        "video": None,
        "plots": ["plots/eval_summary.png"],
        "keyframes": kfs,
    },
    "diagnostics": f"stage {stage} rmse={rmse}",
}
(out / "metrics.json").write_text(json.dumps(report))
`;
    initRepo(repo, {
      "gain.txt": "0\n",
      "scripts/eval_sim.py": evalScript,
    });

    const codexModels: ModelDescriptor[] = [
      { id: "gpt-6.2-astra", displayName: "Astra Vision", provider: "codex", supportedEfforts: ["high"], supportsVision: true },
    ];
    const agyModels: ModelDescriptor[] = [
      { id: "gemini-4-neon", displayName: "Neon", provider: "agy", supportedEfforts: ["xhigh"], supportsVision: true },
      { id: "gemini-4-carbon", displayName: "Carbon", provider: "agy", supportedEfforts: ["high"], supportsVision: true },
    ];

    let devStage = 0;
    const makeAdapters = () => {
      const codex = new RecordingAdapter("codex", codexModels, (ctx) => {
        if (ctx.text.includes("（architect）")) {
          return `# Spec for stage ${devStage + 1}`;
        }
        return "ok";
      });
      const agy = new RecordingAdapter("agy", agyModels, (ctx) => {
        if (ctx.text.includes("（lead_dev）")) {
          devStage += 1;
          writeFileSync(join(ctx.session.cwd, "gain.txt"), `${devStage}\n`);
          return `Updated gain.txt to stage ${devStage}`;
        }
        if (ctx.text.includes("（reviewer）")) {
          return JSON.stringify({ approved: true, severity: "none", summary: "LGTM", issues: [] });
        }
        return "ok";
      });
      return { codex, agy };
    };

    const workflow = loadTemplate();
    for (const edge of workflow.edges) edge.breakpoint = edge.kind === "iteration_feedback";
    const simNode = workflow.nodes.find((n) => n.type === "sim.mujoco")!;
    simNode.config.watchdogEnabled = false;
    const gateNode = workflow.nodes.find((n) => n.type === "control.loop_gate")!;
    gateNode.config.maxIterations = 6;
    gateNode.config.patience = 2;
    gateNode.config.minImprovementRatio = 0.02;
    gateNode.config.passExpression = "report.exploded == false && report.metrics.traj_rmse_m < 0.015";

    let runId = "";
    let firstSimId = "";
    let firstSimSha = "";
    let decisionId = "";

    // Stop at the feedback breakpoint after round one.
    const firstAdapters = makeAdapters();
    const daemon1 = await startSimFlowDaemon({ dataDir, adapters: firstAdapters });
    const client1 = await openRpcClient(daemon1.port, daemon1.authToken);
    try {
      const project = await client1.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "E2E" });
      const created = await client1.rpc<{ id: string }>("runs/create", { projectId: project.id, workflow });
      runId = created.id;

      await client1.rpc("workflow/start", { runId });
      await expect.poll(() => daemon1.store.getRun(runId)?.status, { timeout: 15_000 }).toBe("paused");

      const pausedRun = daemon1.store.getRun(runId)!;
      expect(pausedRun.generation).toBe(1);
      expect(pausedRun.current_iteration).toBe(2);
      expect(pausedRun.max_iterations).toBe(2);
      decisionId = daemon1.store.listPendingDecisions(runId)[0]!.id;

      const simsBeforeRestart = daemon1.store.listSimIterations(runId);
      expect(simsBeforeRestart).toHaveLength(1);
      firstSimId = simsBeforeRestart[0]!.id;
      firstSimSha = simsBeforeRestart[0]!.commit_sha;
      expect(firstSimSha).toMatch(/^[a-f0-9]{40}$/i);

      const archTurns1 = firstAdapters.codex.turns.filter((t) => t.text.includes("（architect）"));
      expect(archTurns1).toHaveLength(1);
      expect(archTurns1[0]!.images).toBeUndefined();
    } finally {
      client1.close();
      await daemon1.close();
    }

    // Release the durable feedback breakpoint twice to check single-winner behavior.
    const secondAdapters = makeAdapters();
    const daemon2 = await startSimFlowDaemon({ dataDir, adapters: secondAdapters });
    const client2 = await openRpcClient(daemon2.port, daemon2.authToken);
    try {
      // Confirm paused state survived restart
      expect(daemon2.store.getRun(runId)?.status).toBe("paused");
      expect(daemon2.store.getRun(runId)?.generation).toBe(1);

      const [resA, resB] = await Promise.all([
        client2.rpc<{ released: boolean }>("decisions/releaseBreakpoint", { runId, decisionId }),
        client2.rpc<{ released: boolean }>("decisions/releaseBreakpoint", { runId, decisionId }),
      ]);
      expect([resA.released, resB.released].sort()).toEqual([false, true]);

      await expect.poll(() => daemon2.store.getRun(runId)?.status, { timeout: 12_000 }).toBe("exhausted");

      const finalRun = daemon2.store.getRun(runId)!;
      expect(finalRun.generation).toBe(1);
      expect(finalRun.current_iteration).toBe(2);
      expect(finalRun.best_sim_iteration_id).toBe(firstSimId);
      expect(daemon2.store.listSimIterations(runId).map((sim) => sim.runner_status)).toEqual(["completed", "timeout"]);

      const archExecs = daemon2.store
        .listExecutions(runId)
        .filter((e) => e.node_id === "codex_architect" && e.iteration >= 2);
      expect(archExecs).toHaveLength(1);
      expect(archExecs[0]!.generation).toBe(1);
      expect(archExecs[0]!.iteration).toBe(2);
      const arch2Input = JSON.parse(archExecs[0]!.input_json) as { fromNodeId: string; simIterationId?: string };
      expect(arch2Input.fromNodeId).toBe("convergence_gate");
      expect(arch2Input.simIterationId).toBe(firstSimId);

      const archTurnsAfterRestart = secondAdapters.codex.turns.filter((t) => t.text.includes("（architect）"));
      expect(archTurnsAfterRestart).toHaveLength(1);
      const arch2Turn = archTurnsAfterRestart[0]!;
      expect(arch2Turn.images).toHaveLength(5);
      expect(basename(arch2Turn.images![0]!)).toBe("eval_summary.png");
      expect(arch2Turn.images!.slice(1).map((p) => basename(p))).toEqual([
        "kf_1_1.png",
        "kf_1_2.png",
        "kf_1_3.png",
        "kf_1_4.png",
      ]);
      expect(arch2Turn.text).toContain("第 1 轮 尝试 #1");
      expect(arch2Turn.text).toContain(firstSimSha);
      expect(arch2Turn.text).toContain("← 本次反馈");
      expect(arch2Turn.text).toContain("★ 最优");
      expect(daemon2.store.listRoomMessages(runId).at(-1)?.attachments?.some((path) => path.endsWith("metrics.json"))).toBe(true);

      // Confirm summary_history.json was exported from SQLite
      const historyPath = join(repo, ".simflow", "runs", runId, "summary_history.json");
      expect(existsSync(historyPath)).toBe(true);
      const exportedHistory = JSON.parse(readFileSync(historyPath, "utf8")) as { generation: number; entries: unknown[] };
      expect(exportedHistory.generation).toBe(1);
      expect(exportedHistory.entries).toHaveLength(2);
    } finally {
      client2.close();
      await daemon2.close();
    }
  });

  it("handles text-only models, missing images, reuseSession=false, and deterministic SQLite trend reconstruction", async () => {
    const root = tempDir("simflow-text-only-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");

    // Eval script writes metrics.json referencing non-existent images
    const evalScript = `
import json, pathlib, sys
out = pathlib.Path(sys.argv[sys.argv.index("--out-dir") + 1])
out.mkdir(parents=True, exist_ok=True)
stage = int(pathlib.Path("gain.txt").read_text().strip())
rmse = 0.05 if stage == 1 else 0.01
report = {
    "status": "completed",
    "exploded": False,
    "metrics": {"traj_rmse_m": rmse},
    "checks": [{"name": "finite", "passed": True}],
    "artifacts": {"video": None, "plots": ["plots/missing.png"], "keyframes": ["keyframes/missing.png"]},
    "diagnostics": f"text-only stage {stage}",
}
(out / "metrics.json").write_text(json.dumps(report))
`;
    initRepo(repo, { "gain.txt": "0\n", "scripts/eval_sim.py": evalScript });

    let stage = 0;
    const codex = new RecordingAdapter(
      "codex",
      [{ id: "text-only-codex", displayName: "Text Only", provider: "codex", supportedEfforts: ["high"], supportsVision: false }],
      () => `# Spec`,
    );
    const agy = new RecordingAdapter(
      "agy",
      [{ id: "agy-m", displayName: "AGY", provider: "agy", supportedEfforts: ["high"], supportsVision: false }],
      (ctx) => {
        if (ctx.text.includes("（lead_dev）")) {
          stage += 1;
          writeFileSync(join(ctx.session.cwd, "gain.txt"), `${stage}\n`);
          return "edited";
        }
        return JSON.stringify({ approved: true, severity: "none", summary: "ok", issues: [] });
      },
    );

    const workflow = loadTemplate();
    for (const edge of workflow.edges) edge.breakpoint = false;
    const arch = workflow.nodes.find((n) => n.role === "architect")!;
    arch.config.model = "text-only-codex";
    arch.config.reuseSession = false;
    workflow.nodes.find((n) => n.type === "sim.mujoco")!.config.watchdogEnabled = false;

    const daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client = await openRpcClient(daemon.port, daemon.authToken);
    try {
      const proj = await client.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "TextOnly" });
      const created = await client.rpc<{ id: string }>("runs/create", { projectId: proj.id, workflow });
      await client.rpc("workflow/start", { runId: created.id });
      await expect.poll(() => daemon.store.getRun(created.id)?.status, { timeout: 15_000 }).toBe("awaiting_merge");

      const archTurns = codex.turns.filter((t) => t.text.includes("（architect）"));
      expect(archTurns).toHaveLength(2);
      // Text-only model receives NO images, yet still receives trend & diagnostics
      expect(archTurns[1]!.images).toBeUndefined();
      expect(archTurns[1]!.text).toContain("跨轮仿真收敛趋势");
      expect(archTurns[1]!.text).toContain("text-only stage 1");

      // Deterministic reconstruction after reopening SQLite
      const rows1 = daemon.store.listSimIterations(created.id);
      const summary1 = buildSimConvergenceSummary({
        rows: rows1,
        generation: 1,
        primaryMetric: "traj_rmse_m",
        direction: "minimize",
        triggerSimIterationId: rows1[0]!.id,
      });
      const summary2 = buildSimConvergenceSummary({
        rows: daemon.store.listSimIterations(created.id),
        generation: 1,
        primaryMetric: "traj_rmse_m",
        direction: "minimize",
        triggerSimIterationId: rows1[0]!.id,
      });
      expect(summary1.markdown).toBe(summary2.markdown);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  it("picks the earlier better attempt within the same iteration and checks out its exact SHA non-destructively via RPC", async () => {
    const root = tempDir("simflow-cand-");
    const repo = join(root, "repo");
    const dataDir = join(root, "app");
    initRepo(repo, { "ctrl.py": "gain = 0.0\n" });

    const codex = new RecordingAdapter("codex", [{ id: "m", displayName: "M", provider: "codex", supportedEfforts: [], supportsVision: false }], () => "ok");
    const agy = new RecordingAdapter("agy", [{ id: "m", displayName: "M", provider: "agy", supportedEfforts: [], supportsVision: false }], () => "ok");

    const daemon = await startSimFlowDaemon({ dataDir, adapters: { codex, agy } });
    const client = await openRpcClient(daemon.port, daemon.authToken);
    try {
      const project = await client.rpc<{ id: string }>("projects/upsert", { repoPath: repo, name: "Cand" });
      const run = await client.rpc<{ id: string; worktree_path: string }>("runs/create", { projectId: project.id });
      const otherRun = await client.rpc<{ id: string }>("runs/create", { projectId: project.id, title: "Other" });

      // Create two distinct commits in the run worktree
      writeFileSync(join(run.worktree_path, "ctrl.py"), "gain = 1.5 # earlier better attempt\n");
      execFileSync("git", ["-C", run.worktree_path, "add", "."]);
      execFileSync("git", ["-C", run.worktree_path, "commit", "-qm", "attempt 1"]);
      const sha1 = execFileSync("git", ["-C", run.worktree_path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

      writeFileSync(join(run.worktree_path, "ctrl.py"), "gain = 9.9 # later worse attempt\n");
      execFileSync("git", ["-C", run.worktree_path, "add", "."]);
      execFileSync("git", ["-C", run.worktree_path, "commit", "-qm", "attempt 2"]);
      const sha2 = execFileSync("git", ["-C", run.worktree_path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

      // Leave an uncommitted draft file in the original worktree
      const draftPath = join(run.worktree_path, "unsaved_draft.txt");
      writeFileSync(draftPath, "do not lose this draft\n");

      // Record two same-iteration attempts: attempt 1 (0.025, BETTER) and attempt 2 (0.060, WORSE)
      const sim1 = daemon.store.recordSimIteration({
        runId: run.id,
        generation: 1,
        iteration: 1,
        attempt: 1,
        commitSha: sha1,
        manifest: { eligible: true },
        runnerStatus: "completed",
        reportStatus: "valid",
        passed: false,
        exploded: false,
        primaryMetricName: "traj_rmse_m",
        primaryMetricValue: 0.025,
        diagnostics: "attempt 1 better",
      });
      const sim2 = daemon.store.recordSimIteration({
        runId: run.id,
        generation: 1,
        iteration: 1,
        attempt: 2,
        commitSha: sha2,
        manifest: { eligible: true },
        runnerStatus: "completed",
        reportStatus: "valid",
        passed: false,
        exploded: false,
        primaryMetricName: "traj_rmse_m",
        primaryMetricValue: 0.06,
        diagnostics: "attempt 2 worse",
      });
      // Legacy HEAD record that cannot be precisely restored
      const legacySim = daemon.store.recordSimIteration({
        runId: run.id,
        generation: 1,
        iteration: 2,
        attempt: 1,
        commitSha: "HEAD",
        manifest: { eligible: false },
        runnerStatus: "error",
        reportStatus: "missing",
        passed: null,
        exploded: null,
      });

      // Even before best_sim_iteration_id is explicitly set (legacy run compatibility), runs/state resolves sim1!
      const state = await client.rpc<DaemonRunState>("runs/state", { runId: run.id });
      expect(state.bestSimIterationId).toBe(sim1.id);

      // Cross-run ownership check must reject using sim1 from otherRun
      await expect(
        client.rpc("runs/checkoutCandidate", { runId: otherRun.id, simIterationId: sim1.id }),
      ).rejects.toThrow(/找不到属于当前运行的仿真记录/);

      // Legacy HEAD record must reject with clear message
      await expect(
        client.rpc("runs/checkoutCandidate", { runId: run.id, simIterationId: legacySim.id }),
      ).rejects.toThrow(/无法精确恢复/);

      // Checkout best candidate (explicitly passing sim1, which matches bestSimIterationId)
      const checkedOut = await client.rpc<{
        ok: boolean;
        simIterationId: string;
        commitSha: string;
        branchName: string;
        worktreePath: string;
      }>("runs/checkoutCandidate", { runId: run.id, simIterationId: state.bestSimIterationId });
      expect(checkedOut.ok).toBe(true);
      expect(checkedOut.simIterationId).toBe(sim1.id);
      expect(checkedOut.commitSha).toBe(sha1);

      const candidateHead = execFileSync("git", ["-C", checkedOut.worktreePath, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      expect(candidateHead).toBe(sha1);
      expect(readFileSync(join(checkedOut.worktreePath, "ctrl.py"), "utf8")).toContain("earlier better attempt");

      // Original worktree and uncommitted draft file are completely preserved
      expect(readFileSync(draftPath, "utf8")).toBe("do not lose this draft\n");
      expect(readFileSync(join(run.worktree_path, "ctrl.py"), "utf8")).toContain("later worse attempt");

      // Also verify manually selecting sim2 checks out sha2
      const checkedOut2 = await client.rpc<{ ok: boolean; commitSha: string; worktreePath: string }>(
        "runs/checkoutCandidate",
        { runId: run.id, simIterationId: sim2.id },
      );
      expect(checkedOut2.ok).toBe(true);
      expect(execFileSync("git", ["-C", checkedOut2.worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(sha2);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
