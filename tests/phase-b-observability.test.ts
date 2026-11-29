import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerAdapter } from "@simflow/adapters";
import type { DaemonRunState } from "@simflow/daemon";
import { SCHEMA_VERSION, SimFlowStore } from "@simflow/db";
import type { WorkflowGraphSpec } from "@simflow/protocol";
import { handleArtifactProtocolRequest, resolveAllowedArtifactFile } from "../apps/desktop/src/main/artifact-protocol";
import { useAppStore } from "../apps/desktop/src/renderer/src/store/useAppStore";
import workflowTemplate from "../templates/workflows/mujoco-dual-agent-loop.simflow.json";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe("Phase B Observability & Governance: OPT-07, OPT-08, OPT-09, DB Migration", () => {
  it("OPT-07: simflow_eval.py uses constant 4 deferred keyframe renders, streaming video, and computes settling/overshoot/energy metrics", () => {
    const tmp = makeTempDir("simflow-opt07-");
    const outDir = join(tmp, "out");
    const harnessDir = resolve(process.cwd(), "templates/mujoco_harness");

    const script = `
import json, sys, types
from pathlib import Path
import numpy as np

sys.path.insert(0, ${JSON.stringify(harnessDir)})

# Fake mujoco module to verify deferred keyframe render count & physics metrics deterministically
render_calls = {"count": 0}
video_frames = {"appended": 0, "closed": False}

class FakeWarning:
    def __init__(self):
        self.number = 0

class FakeOpt:
    def __init__(self):
        self.timestep = 0.01
        self.enableflags = 0

class FakeModel:
    def __init__(self):
        self.opt = FakeOpt()
        self.nu = 2
        self.nmocap = 0

class FakeData:
    def __init__(self, model=None):
        self.time = 0.0
        self.qpos = np.array([0.0, 0.0, 1.0, 0.0], dtype=float)
        self.qvel = np.zeros(4, dtype=float)
        self.qacc = np.zeros(4, dtype=float)
        self.qfrc_actuator = np.zeros(2, dtype=float)
        self.ctrl = np.zeros(2, dtype=float)
        self.ncon = 0
        self.contact = []
        self.warning = [FakeWarning() for _ in range(10)]
        self.energy = np.array([1.0, 0.0], dtype=float)

class FakeRenderer:
    def __init__(self, model, height=480, width=640):
        self.h = height
        self.w = width
    def update_scene(self, data):
        pass
    def render(self):
        render_calls["count"] += 1
        return np.zeros((4, 4, 3), dtype=np.uint8)

fake_mujoco = types.ModuleType("mujoco")
fake_mujoco.mjtEnableBit = types.SimpleNamespace(mjENBL_ENERGY=1)
fake_mujoco.mjtWarning = types.SimpleNamespace(mjWARN_BADQPOS=0, mjWARN_BADQVEL=1, mjWARN_BADQACC=2)
fake_mujoco.MjData = FakeData
fake_mujoco.Renderer = FakeRenderer

def fake_mj_forward(model, data):
    pass

def fake_mj_step(model, data):
    data.time += model.opt.timestep
    # Make robots gradually approach each other (monotonically decreasing min_pair_dist for 150 steps)
    dist = max(0.05, 1.0 - 0.005 * (data.time / model.opt.timestep))
    data.qpos[0] = 0.0
    data.qpos[2] = dist
    # Inject a known energy spike at t ~ 0.50s (jump = 2.5 J)
    if abs(data.time - 0.50) < 0.006:
        data.energy[0] = 3.5
    else:
        data.energy[0] = 1.0

fake_mujoco.mj_forward = fake_mj_forward
fake_mujoco.mj_step = fake_mj_step
sys.modules["mujoco"] = fake_mujoco

# Fake imageio.v2 to verify streaming writer and PNG writes without ffmpeg dependency
class FakeWriter:
    def append_data(self, frame):
        video_frames["appended"] += 1
    def close(self):
        video_frames["closed"] = True

fake_imageio_v2 = types.ModuleType("imageio.v2")
fake_imageio_v2.imwrite = lambda path, img: Path(path).write_bytes(b"PNG")
fake_imageio_v2.get_writer = lambda path, fps=30: (Path(path).write_bytes(b"MP4"), FakeWriter())[1]
fake_imageio = types.ModuleType("imageio")
fake_imageio.v2 = fake_imageio_v2
sys.modules["imageio"] = fake_imageio
sys.modules["imageio.v2"] = fake_imageio_v2

import simflow_eval as se

model = FakeModel()
data = FakeData(model)

# Error profile: starts at 0.10, rises to peak 0.15 over t in [0, 0.4] (40 monotonically rising updates!),
# then decays below settling_band_m=0.02 at t=1.20s and stays <= 0.01 until t=2.0s (dwell 0.8s >= 0.5s).
def get_pos(m, d):
    return np.array([[d.qpos[0], 0.0], [d.qpos[2], 0.0]], dtype=float)

def get_ref(t):
    if t <= 0.4:
        err = 0.10 + 0.125 * t
    elif t < 1.2:
        err = 0.15 - (0.14 * (t - 0.4) / 0.8)
    else:
        err = 0.008
    # Reference shifted along y by err so Euclidean error norm == err regardless of x distance
    return np.array([[data.qpos[0], err], [data.qpos[2], err]], dtype=float)

# Test 1: enable_video=False, enable_live_preview=False -> MUST render EXACTLY 4 keyframes despite 200 steps & 150+ extremum updates!
cfg = se.SimEvalConfig(
    out_dir=Path(${JSON.stringify(outDir)}),
    duration_sec=2.0,
    control_hz=50.0,
    enable_render=True,
    enable_video=False,
    enable_live_preview=False,
    enable_energy_check=True,
    max_energy_jump_j=5.0,
    settling_band_m=0.02,
    settling_dwell_sec=0.5,
)
report = se.run_mujoco_evaluation(
    model, data,
    controller_fn=lambda m, d, t: np.array([0.1, -0.1]),
    get_robot_positions_fn=get_pos,
    get_ref_positions_fn=get_ref,
    cfg=cfg,
)
keyframe_render_count = render_calls["count"]

# Test 2: enable_video=True -> verifies streaming video writer receives frames & closes
render_calls["count"] = 0
data2 = FakeData(model)
cfg2 = se.SimEvalConfig(
    out_dir=Path(${JSON.stringify(join(tmp, "out_video"))}),
    duration_sec=0.5,
    control_hz=50.0,
    fps=10,
    enable_render=True,
    enable_video=True,
    enable_live_preview=False,
)
report2 = se.run_mujoco_evaluation(
    model, data2,
    controller_fn=lambda m, d, t: np.array([0.1, -0.1]),
    get_robot_positions_fn=lambda m, d: np.array([[0.0, 0.0], [1.0, 0.0]]),
    get_ref_positions_fn=lambda t: np.array([[0.0, 0.01], [1.0, 0.01]]),
    cfg=cfg2,
)

print(json.dumps({
    "keyframe_render_count": keyframe_render_count,
    "keyframes": report["artifacts"]["keyframes"],
    "metrics": report["metrics"],
    "checks": report["checks"],
    "video_frames": video_frames,
    "video_rel": report2["artifacts"]["video"],
    "video_total_renders": render_calls["count"],
}))
`;

function findPythonWithNumpy(): string {
  const candidates = ["python3"];
  const home = homedir();
  for (const base of [join(home, "miniconda3"), join(home, "anaconda3"), join(home, ".conda")]) {
    const rootPy = join(base, "bin", "python");
    if (existsSync(rootPy)) candidates.push(rootPy);
    const envsDir = join(base, "envs");
    if (existsSync(envsDir)) {
      for (const envName of readdirSync(envsDir)) {
        const envPy = join(envsDir, envName, "bin", "python");
        if (existsSync(envPy)) candidates.push(envPy);
      }
    }
  }
  for (const py of candidates) {
    try {
      execFileSync(py, ["-c", "import numpy"], { stdio: "ignore" });
      return py;
    } catch {
      // try next interpreter
    }
  }
  throw new Error("No Python interpreter with numpy found for OPT-07 test");
}

    const pythonBin = findPythonWithNumpy();
    const stdout = execFileSync(pythonBin, ["-c", script], { encoding: "utf8" });
    const parsed = JSON.parse(stdout.trim()) as {
      keyframe_render_count: number;
      keyframes: string[];
      metrics: Record<string, number | null>;
      checks: Array<{ name: string; passed: boolean; detail: string }>;
      video_frames: { appended: number; closed: boolean };
      video_rel: string | null;
      video_total_renders: number;
    };

    // Constant 4 keyframe renders across 200 physics steps (with 40+ peak_err & 150+ min_dist updates)
    expect(parsed.keyframe_render_count).toBe(4);
    expect(parsed.keyframes).toHaveLength(4);
    expect(parsed.metrics.settling_time_sec).toBeGreaterThanOrEqual(1.1);
    expect(parsed.metrics.settling_time_sec).toBeLessThanOrEqual(1.25);
    expect(parsed.metrics.overshoot_ratio).toBeGreaterThan(0.4);
    expect(parsed.metrics.max_energy_jump_j).toBeCloseTo(2.5, 2);
    expect(parsed.checks.find((c) => c.name === "energy_stability")?.passed).toBe(true);

    // Streaming video writer received frames & closed cleanly
    expect(parsed.video_rel).toBe("rollout.mp4");
    expect(parsed.video_frames.appended).toBeGreaterThanOrEqual(5);
    expect(parsed.video_frames.closed).toBe(true);
    expect(parsed.video_total_renders).toBe(parsed.video_frames.appended + 4);
    expect(existsSync(join(outDir, "metrics.json"))).toBe(true);
  });

  it("OPT-08: simflow-artifact protocol serves whitelisted media with HTTP Range and rejects out-of-root/symlink escapes", async () => {
    const repo = makeTempDir("simflow-opt08-repo-");
    const outside = makeTempDir("simflow-opt08-outside-");
    const runsDir = join(repo, ".simflow", "runs", "run-1");
    mkdirSync(runsDir, { recursive: true });

    const videoFile = join(runsDir, "rollout.mp4");
    writeFileSync(videoFile, "0123456789abcdef", "utf8");

    const secretFile = join(outside, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET", "utf8");

    const repoRootFile = join(repo, "README.md");
    writeFileSync(repoRootFile, "repo readme", "utf8");

    const escapeLink = join(runsDir, "escape.txt");
    symlinkSync(secretFile, escapeLink);

    const allowedRepos = [repo];
    expect(resolveAllowedArtifactFile(videoFile, allowedRepos)).toBeTruthy();
    expect(resolveAllowedArtifactFile(secretFile, allowedRepos)).toBeNull();
    expect(resolveAllowedArtifactFile(repoRootFile, allowedRepos)).toBeNull();
    expect(resolveAllowedArtifactFile(escapeLink, allowedRepos)).toBeNull();
    expect(resolveAllowedArtifactFile(join(runsDir, "..", "..", "..", "README.md"), allowedRepos)).toBeNull();

    // 200 full read
    const okResp = await handleArtifactProtocolRequest(
      new Request(`simflow-artifact://local?path=${encodeURIComponent(videoFile)}`),
      () => allowedRepos,
    );
    expect(okResp.status).toBe(200);
    expect(okResp.headers.get("content-type")).toBe("video/mp4");
    expect(okResp.headers.get("accept-ranges")).toBe("bytes");
    expect(await okResp.text()).toBe("0123456789abcdef");

    // 206 partial Range read (HTML5 video seek)
    const rangeResp = await handleArtifactProtocolRequest(
      new Request(`simflow-artifact://local?path=${encodeURIComponent(videoFile)}`, {
        headers: { range: "bytes=2-6" },
      }),
      () => allowedRepos,
    );
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get("content-range")).toBe("bytes 2-6/16");
    expect(await rangeResp.text()).toBe("23456");

    // 416 invalid Range
    const badRangeResp = await handleArtifactProtocolRequest(
      new Request(`simflow-artifact://local?path=${encodeURIComponent(videoFile)}`, {
        headers: { range: "bytes=100-200" },
      }),
      () => allowedRepos,
    );
    expect(badRangeResp.status).toBe(416);

    // 403 symlink escape & outside file
    const escapeResp = await handleArtifactProtocolRequest(
      new Request(`simflow-artifact://local?path=${encodeURIComponent(escapeLink)}`),
      () => allowedRepos,
    );
    expect(escapeResp.status).toBe(403);

    const outsideResp = await handleArtifactProtocolRequest(
      new Request(`simflow-artifact://local?path=${encodeURIComponent(secretFile)}`),
      () => allowedRepos,
    );
    expect(outsideResp.status).toBe(403);
  });

  it("OPT-08: CodexAppServerAdapter maps item/started & item/completed to tool_call events, and useAppStore buffers logs, tool calls, and reconnect replay", async () => {
    vi.useFakeTimers();

    // 1. Codex adapter tool call mapping
    const adapter = new CodexAppServerAdapter();
    const emitted: Array<{ type: string; toolName?: string; ok?: boolean; callId?: string }> = [];
    adapter.onEvent((ev) => emitted.push(ev as typeof emitted[number]));

    adapter.handleNotification(
      "item/started",
      {
        threadId: "thr-1",
        turnId: "turn-1",
        item: { id: "call-1", type: "commandExecution", command: "pytest -q" },
      },
      1,
    );
    adapter.handleNotification(
      "item/completed",
      {
        threadId: "thr-1",
        turnId: "turn-1",
        item: { id: "call-1", type: "commandExecution", status: "completed", exitCode: 0, aggregatedOutput: "3 passed" },
      },
      1,
    );

    expect(emitted.some((e) => e.type === "tool_call_start" && e.callId === "call-1" && e.toolName === "commandExecution")).toBe(true);
    expect(emitted.some((e) => e.type === "tool_call_end" && e.callId === "call-1" && e.ok === true)).toBe(true);

    // 2. Store real-time sim logs (500-line ring buffer), tool call capsules, and WS reconnect replay
    const store = new SimFlowStore(":memory:");
    const workflow = workflowTemplate as WorkflowGraphSpec;
    const project = store.upsertProject({ name: "ObsProject", repoPath: "/obs" });
    const run = store.createRun({ projectId: project.id, title: "ObsRun", worktreePath: "/obs", branchName: "obs", workflow });
    let receive: ((ev: Record<string, unknown>) => void) | undefined;
    const replayCalls: Array<{ runId: string; afterSeq: number }> = [];

    vi.stubGlobal("window", {
      simflow: {
        rpc: async (method: string, params: Record<string, unknown> = {}) => {
          if (method === "runs/state") {
            return {
              run: store.getRun(run.id)!,
              project,
              executions: [],
              pendingDecisions: [],
              roomMessages: [],
              turns: [],
              simIterations: [],
              bestSimIterationId: null,
              lastEvent: { seq: 5, kind: "workflow_started", payload: {}, createdAt: Date.now() },
              diff: "",
              hasFollowUp: false,
            } satisfies DaemonRunState;
          }
          if (method === "runs/replayEvents") {
            replayCalls.push({ runId: String(params.runId), afterSeq: Number(params.afterSeq) });
            return [
              {
                seq: 6,
                kind: "room_message",
                payload: {
                  message: {
                    id: "msg-replayed-6",
                    runId: run.id,
                    seq: 1,
                    sender: "user",
                    target: "all",
                    kind: "chat",
                    content: "断线期间发送的消息",
                    createdAt: Date.now(),
                  },
                },
                createdAt: Date.now(),
              },
            ];
          }
          if (method === "system/models") return [];
          if (method === "system/conda") return { envs: [] };
          return [];
        },
        onEvent: (cb: typeof receive) => {
          receive = cb;
          return () => {
            receive = undefined;
          };
        },
      },
    });

    const dispose = useAppStore.getState().initialize();
    try {
      await useAppStore.getState().selectRun(run.id);
      expect(useAppStore.getState().lastEventSeq).toBe(5);

      // Push 520 log lines -> capped at 500
      for (let i = 1; i <= 520; i++) {
        receive?.({ type: "sim_log", runId: run.id, stream: i % 2 === 0 ? "stderr" : "stdout", chunk: `line-${i}\n` });
      }
      // Push tool_call_start & tool_call_end
      receive?.({
        type: "agent_event",
        runId: run.id,
        generation: run.generation,
        nodeId: "agy_neon_dev",
        event: {
          type: "tool_call_start",
          runtime: "codex",
          sessionId: "s1",
          turnId: "t1",
          callId: "c1",
          toolName: "commandExecution",
          argsSummary: "pytest -q",
        },
      });
      await vi.advanceTimersByTimeAsync(25);
      expect(useAppStore.getState().simLogs).toHaveLength(500);
      expect(useAppStore.getState().simLogs[0]?.text).toBe("line-21");
      expect(useAppStore.getState().simLogs.at(-1)?.text).toBe("line-520");
      expect(useAppStore.getState().toolCalls.agy_neon_dev?.[0]).toMatchObject({
        callId: "c1",
        toolName: "commandExecution",
        status: "running",
      });
      expect(useAppStore.getState().nodeRuntime.agy_neon_dev?.status).toBe("tooling");

      receive?.({
        type: "agent_event",
        runId: run.id,
        generation: run.generation,
        nodeId: "agy_neon_dev",
        event: {
          type: "tool_call_end",
          runtime: "codex",
          sessionId: "s1",
          turnId: "t1",
          callId: "c1",
          ok: true,
          outputSummary: "all passed",
        },
      });
      await vi.advanceTimersByTimeAsync(25);
      expect(useAppStore.getState().toolCalls.agy_neon_dev?.[0]).toMatchObject({
        callId: "c1",
        status: "ok",
        outputSummary: "all passed",
      });

      // Trigger WS reconnect replay
      receive?.({ type: "daemon_reconnected" });
      await vi.advanceTimersByTimeAsync(50);
      expect(replayCalls).toEqual([{ runId: run.id, afterSeq: 5 }]);
      expect(useAppStore.getState().lastEventSeq).toBe(6);
      expect(useAppStore.getState().roomMessages.some((m) => m.id === "msg-replayed-6")).toBe(true);
    } finally {
      dispose();
      store.close();
    }
  });

  it("OPT-09 & DB Migration: upgrades a v1 SQLite database to the current schema with automatic backup, composite indexes, and fast getLastRunEvent", () => {
    const dir = makeTempDir("simflow-db-mig-");
    const dbPath = join(dir, "simflow.db");

    // 1. Hand-craft a legacy v1 SQLite file matching exact v1 schema (without v2/v3/v4 columns, join_slots, or OPT-09 indexes)
    const createV1Script = `
import sqlite3, json, time
db_path = ${JSON.stringify(dbPath)}
workflow_json = ${JSON.stringify(JSON.stringify(workflowTemplate))}
conn = sqlite3.connect(db_path)
conn.executescript("""
CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
CREATE TABLE component_presets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, node_json TEXT NOT NULL);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  conda_env TEXT,
  default_sim_config TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  workflow_json TEXT NOT NULL,
  current_iteration INTEGER NOT NULL DEFAULT 0,
  max_iterations INTEGER NOT NULL DEFAULT 5,
  best_iteration INTEGER,
  generation INTEGER NOT NULL DEFAULT 1,
  consensus_version INTEGER NOT NULL DEFAULT 0,
  consensus_md_path TEXT,
  deferred_room_seq_ceiling INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE node_sessions (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  node_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  external_session_id TEXT,
  last_synced_room_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, node_id)
);
CREATE TABLE room_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, seq)
);
CREATE TABLE agent_turns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  execution_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  external_turn_id TEXT,
  room_seq_from INTEGER,
  room_seq_to INTEGER,
  consensus_version INTEGER,
  prompt_ref TEXT,
  prompt_summary TEXT,
  reasoning_summary TEXT,
  response_text TEXT,
  tool_calls_json TEXT,
  diff_patch TEXT,
  commit_sha TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (run_id, node_id) REFERENCES node_sessions(run_id, node_id)
);
CREATE TABLE sim_iterations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  execution_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  commit_sha TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  runner_status TEXT NOT NULL,
  report_status TEXT NOT NULL,
  passed INTEGER,
  exploded INTEGER,
  primary_metric_name TEXT,
  primary_metric_value REAL,
  metrics_json TEXT,
  video_path TEXT,
  plots_json TEXT,
  keyframes_json TEXT,
  diagnostics TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, generation, iteration, attempt)
);
CREATE TABLE node_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  activation_key TEXT NOT NULL,
  node_id TEXT NOT NULL,
  iteration INTEGER NOT NULL,
  review_attempt INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,
  input_json TEXT NOT NULL,
  result_json TEXT,
  UNIQUE (run_id, activation_key)
);
CREATE TABLE run_events (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE pending_decisions (
  id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES node_executions(id),
  kind TEXT NOT NULL,
  request_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  decision_json TEXT,
  UNIQUE (execution_id, request_key)
);
CREATE TABLE worktree_leases (
  worktree_path TEXT PRIMARY KEY,
  owner_execution_id TEXT REFERENCES node_executions(id),
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER
);
""")
now = int(time.time() * 1000)
conn.execute(
  "INSERT INTO projects(id, name, repo_path, conda_env, default_sim_config, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ("proj-v1", "LegacyProj", "/legacy/repo", None, None, now),
)
conn.execute(
  "INSERT INTO workflow_runs(id, project_id, title, status, worktree_path, branch_name, workflow_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ("run-v1", "proj-v1", "LegacyRun", "aligning", "/legacy/wt", "simflow/legacy", workflow_json, now, now),
)
conn.commit()
conn.close()
`;
    execFileSync("python3", ["-c", createV1Script]);

    // 2. Open with SimFlowStore -> triggers automatic backup & v1 -> v4 migration
    const store = new SimFlowStore(dbPath);
    try {
      const backupPath = `${dbPath}.bak.v1`;
      expect(existsSync(backupPath)).toBe(true);

      // Verify backup kept original v1 schema_version
      const backupVer = execFileSync(
        "python3",
        ["-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(backupPath)}); print(c.execute("SELECT value FROM schema_meta WHERE key='schema_version'").fetchone()[0])`],
        { encoding: "utf8" },
      ).trim();
      expect(backupVer).toBe("1");
      expect(execFileSync("python3", ["-c", `import sqlite3; c=sqlite3.connect(${JSON.stringify(backupPath)}); print(c.execute("SELECT count(*) FROM sqlite_master WHERE name='join_slots'").fetchone()[0])`], { encoding: "utf8" }).trim()).toBe("0");

      // Verify upgraded DB preserved legacy rows & bumped to SCHEMA_VERSION (4)
      expect(store.getProject("proj-v1")?.name).toBe("LegacyProj");
      const migratedRun = store.getRun("run-v1");
      expect(migratedRun?.title).toBe("LegacyRun");
      expect(migratedRun?.base_sha).toBeNull();
      expect(migratedRun?.permission_policy).toBeNull();

      // Verify composite indexes & schema_version=4 in upgraded DB
      const ver = store.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
      expect(Number(ver.value)).toBe(SCHEMA_VERSION);
      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_agent_turns_run_node",
          "idx_agent_turns_exec",
          "idx_sim_iterations_run_gen",
          "idx_pending_decisions_exec",
          "idx_join_slots_run_key",
        ]),
      );

      // 3. OPT-09 performance & indexed follow-up check
      for (let i = 1; i <= 1200; i++) {
        store.appendRunEvent("run-v1", "tick", { i });
      }
      const t0 = performance.now();
      const lastEv = store.getLastRunEvent("run-v1");
      const elapsedMs = performance.now() - t0;
      expect(lastEv?.seq).toBe(1200);
      expect(elapsedMs).toBeLessThan(20);

      // Terminal room seq tracking
      store.appendRoomMessage({ runId: "run-v1", sender: "user", target: "all", kind: "chat", content: "初始需求" });
      store.updateRunStatus("run-v1", "awaiting_merge");
      expect(store.firstFollowUpRoomSeq("run-v1")).toBeNull();

      const followUp = store.appendRoomMessage({ runId: "run-v1", sender: "user", target: "all", kind: "chat", content: "追加需求" });
      expect(store.firstFollowUpRoomSeq("run-v1")).toBe(followUp.seq);
    } finally {
      store.close();
    }
  });
});
