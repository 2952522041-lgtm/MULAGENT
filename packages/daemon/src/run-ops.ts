import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { discoverCondaEnvironments, scanOutputDir } from "@simflow/adapters";
import type { SimFlowStore, SimIterationRow, WorkflowRunRow } from "@simflow/db";
import { resolveRunBestSimCandidate } from "@simflow/engine";
import type { HandoffEnvelope, RpcParams, RpcResult, WorkflowGraphSpec } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";

import type { DaemonMergeResult, DaemonRunDiffResult } from "./types.js";

export interface RunOpsDeps {
  store: SimFlowStore;
  worktrees: WorktreeManager;
  trackViewer: (runId: string, child: ChildProcess) => void;
  artifactsRoot: (run: WorkflowRunRow) => string;
  publish: (runId: string, kind: string, payload: Record<string, unknown>) => void;
}

export async function checkoutSimCandidate(
  deps: RunOpsDeps,
  run: WorkflowRunRow,
  params: Omit<RpcParams<"runs/checkoutCandidate">, "runId">,
): Promise<RpcResult<"runs/checkoutCandidate">> {
  const { store, worktrees, publish } = deps;
  const project = store.getProject(run.project_id);
  if (!project) throw new Error("找不到该运行所属项目");
  let simRecord: SimIterationRow | undefined;
  if (typeof params.simIterationId === "string" && params.simIterationId.trim()) {
    const requested = store.getSimIteration(params.simIterationId.trim());
    if (!requested || requested.run_id !== run.id) throw new Error("找不到属于当前运行的仿真记录");
    simRecord = requested;
  } else {
    const best = resolveRunBestSimCandidate(run, store.listSimIterations(run.id));
    if (!best) throw new Error("当前运行尚无有效的最优仿真候选记录");
    simRecord = store.getSimIteration(best.simIterationId);
  }
  if (!simRecord) throw new Error("找不到可恢复的仿真记录");
  const commitSha = simRecord.commit_sha?.trim() ?? "";
  const shaValid =
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitSha) &&
    (await worktrees.verifyCommitExists(project.repo_path, commitSha));
  if (!shaValid) {
    throw new Error("该仿真记录未保存有效的固定 Git 提交 SHA（或提交已不可用），无法精确恢复候选分支。");
  }
  const customLabel =
    typeof params.candidateLabel === "string" && params.candidateLabel.trim()
      ? params.candidateLabel.trim()
      : `cand-g${simRecord.generation}-i${simRecord.iteration}-a${simRecord.attempt}-${commitSha.slice(0, 7)}-${randomUUID().slice(0, 4)}`;
  const candidate = await worktrees.createCandidateFromSha({
    repoPath: project.repo_path,
    sourceRunId: run.id,
    targetSha: commitSha,
    candidateLabel: customLabel,
  });
  const payload = {
    simIterationId: simRecord.id,
    generation: simRecord.generation,
    iteration: simRecord.iteration,
    attempt: simRecord.attempt,
    commitSha,
    branchName: candidate.branchName,
    worktreePath: candidate.worktreePath,
  };
  publish(run.id, "candidate_checked_out", payload);
  return { ok: true, ...payload };
}

export async function computeRunDiff(
  deps: RunOpsDeps,
  run: WorkflowRunRow,
  params: Omit<RpcParams<"runs/diff">, "runId">,
): Promise<DaemonRunDiffResult> {
  const { store, worktrees, artifactsRoot } = deps;
  const mode: "cumulative" | "latest" | "iteration" =
    params.mode === "latest" || params.mode === "iteration" ? params.mode : "cumulative";
  const filePath = typeof params.filePath === "string" && params.filePath.length ? params.filePath : undefined;
  const emptyResult = (extra: Partial<DaemonRunDiffResult> = {}): DaemonRunDiffResult => ({
    mode,
    fromSha: null,
    toSha: null,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    patch: "",
    truncated: false,
    ...extra,
  });

  if (mode === "cumulative") {
    const baseSha = run.base_sha?.trim() ?? "";
    if (!baseSha || !(await worktrees.verifyCommitExists(run.worktree_path, baseSha))) {
      return emptyResult({
        missingBaseline: true,
        message: "该历史运行未记录起点基线 SHA，无法计算累计 Diff，请切换至最近单步或轮次 Diff。",
      });
    }
    const headSha = await worktrees.getHeadSha(run.worktree_path);
    if (headSha === baseSha) return emptyResult({ fromSha: baseSha, toSha: headSha });
    const structured = await worktrees.getStructuredDiff({
      worktreePath: run.worktree_path,
      fromSha: baseSha,
      toSha: headSha,
      filePath,
    });
    return { mode, ...structured };
  }

  if (mode === "iteration") {
    const allSims = store.listSimIterations(run.id);
    let simRecord: SimIterationRow | undefined;
    if (typeof params.simIterationId === "string" && params.simIterationId.trim()) {
      const found = store.getSimIteration(params.simIterationId.trim());
      if (!found || found.run_id !== run.id) throw new Error("找不到属于当前运行的仿真记录");
      simRecord = found;
    } else {
      const best = resolveRunBestSimCandidate(run, allSims);
      simRecord = best ? store.getSimIteration(best.simIterationId) : allSims.at(-1);
    }
    if (!simRecord) return emptyResult({ message: "暂无仿真轮次记录。" });
    const toSha = simRecord.commit_sha?.trim() ?? "";
    if (!(await worktrees.verifyCommitExists(run.worktree_path, toSha))) {
      return emptyResult({ message: "所选仿真记录未保存有效的固定 Git 提交 SHA。" });
    }
    const idx = allSims.findIndex((s) => s.id === simRecord!.id);
    let fromSha: string | null = null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      const prevSha = allSims[i]!.commit_sha?.trim() ?? "";
      if (prevSha && prevSha !== toSha && (await worktrees.verifyCommitExists(run.worktree_path, prevSha))) {
        fromSha = prevSha;
        break;
      }
    }
    if (!fromSha && run.base_sha && (await worktrees.verifyCommitExists(run.worktree_path, run.base_sha))) {
      fromSha = run.base_sha;
    }
    if (!fromSha) return emptyResult({ toSha, missingBaseline: true, message: "无法确定该轮次的对比基线提交。" });
    if (fromSha === toSha) return emptyResult({ fromSha, toSha });
    const structured = await worktrees.getStructuredDiff({ worktreePath: run.worktree_path, fromSha, toSha, filePath });
    return { mode, ...structured };
  }

  const executions = store.listExecutions(run.id);
  let latestCommitSha: string | null = null;
  for (const execution of [...executions].reverse()) {
    if (execution.state !== "done" || !execution.result_json) continue;
    const env = JSON.parse(execution.result_json) as HandoffEnvelope;
    const hasPatch = (env.artifacts ?? []).some((item) => item.endsWith("/changes.patch"));
    if (hasPatch && env.commitSha && (await worktrees.verifyCommitExists(run.worktree_path, env.commitSha))) {
      latestCommitSha = env.commitSha;
      break;
    }
  }
  if (latestCommitSha) {
    try {
      const structured = await worktrees.getStructuredDiff({
        worktreePath: run.worktree_path,
        fromSha: `${latestCommitSha}~1`,
        toSha: latestCommitSha,
        filePath,
      });
      return { mode, ...structured };
    } catch {
      // Fall through to raw latest patch fallback
    }
  }
  return emptyResult({ patch: latestPatch() });

  function latestPatch() {
    let diff = "";
    for (const execution of [...executions].reverse()) {
      if (execution.state !== "done" || !execution.result_json) continue;
      const envelope = JSON.parse(execution.result_json) as HandoffEnvelope;
      const patch = [...(envelope.artifacts ?? [])].reverse().find((item) => item.endsWith("/changes.patch"));
      if (!patch || !existsSync(patch)) continue;
      const location = realpathSync(patch);
      const subpath = relative(realpathSync(artifactsRoot(run)), location);
      if (subpath === ".." || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) continue;
      diff = statSync(location).size <= 200_000 ? readFileSync(location, "utf8") : `Diff 超过预览大小。文件：${location}`;
      break;
    }
    return diff;
  }
}

export async function mergeRunToTarget(
  deps: RunOpsDeps,
  run: WorkflowRunRow,
  params: Omit<RpcParams<"runs/mergeToTarget">, "runId">,
): Promise<DaemonMergeResult> {
  const { store, worktrees, publish } = deps;
  const project = store.getProject(run.project_id);
  if (!project) throw new Error("找不到该运行所属项目");

  let targetSha = typeof params.targetSha === "string" && params.targetSha.trim() ? params.targetSha.trim() : "";
  if (!targetSha && typeof params.simIterationId === "string" && params.simIterationId.trim()) {
    const simRow = store.getSimIteration(params.simIterationId.trim());
    if (!simRow || simRow.run_id !== run.id) throw new Error("找不到属于当前运行的仿真记录");
    targetSha = simRow.commit_sha?.trim() ?? "";
  }
  if (!targetSha) {
    const best = resolveRunBestSimCandidate(run, store.listSimIterations(run.id));
    targetSha = best?.commitSha ?? (await worktrees.getHeadSha(run.worktree_path));
  }
  if (!(await worktrees.verifyCommitExists(project.repo_path, targetSha))) {
    throw new Error("目标提交 SHA 无效或在仓库中不可用，无法执行合并。");
  }

  const isConfirm = params.confirm === true && params.dryRun !== true;
  if (!isConfirm) {
    const preview = await worktrees.previewMerge({ repoPath: project.repo_path, targetSha });
    return { ok: true, dryRun: true, ...preview };
  }

  if (run.status !== "awaiting_merge" && run.status !== "exhausted") {
    throw new Error("仅允许在待审阅 (awaiting_merge) 或轮次耗尽 (exhausted) 状态下合并到目标仓库。");
  }
  const merged = await worktrees.mergeToTarget({
    repoPath: project.repo_path,
    targetSha,
    expectedTargetHeadSha: typeof params.expectedTargetHeadSha === "string" ? params.expectedTargetHeadSha : undefined,
    expectedTargetBranch: typeof params.expectedTargetBranch === "string" ? params.expectedTargetBranch : undefined,
    commitMessage: `SimFlow: merge ${run.title} (${targetSha.slice(0, 8)})`,
  });
  store.updateRunStatus(run.id, "completed");
  publish(run.id, "run_merged", {
    targetSha,
    mergeCommitSha: merged.mergeCommitSha,
    targetBranch: merged.targetBranch,
    alreadyMerged: merged.alreadyMerged,
    affectedFiles: merged.affectedFiles.map((f) => f.path),
  });
  return { ok: true, dryRun: false, ...merged };
}

export function getSimLiveStatus(deps: RunOpsDeps, run: WorkflowRunRow): RpcResult<"runs/simLiveStatus"> {
  const { store, artifactsRoot } = deps;
  const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
  const simNodeIds = new Set(graph.nodes.filter((n) => n.type === "sim.mujoco").map((n) => n.id));
  const execs = store.listExecutions(run.id).filter((e) => e.generation === run.generation && simNodeIds.has(e.node_id));
  const active = [...execs].reverse().find((e) => e.state === "running") ?? execs.at(-1);
  if (!active) {
    return { running: false, nodeId: null, executionId: null, heartbeat: null, livePreviewPath: null, updatedAt: null };
  }
  const root = artifactsRoot(run);
  const genDir = active.generation === 1 ? root : join(root, `generation_${active.generation}`);
  const simDir = join(genDir, `iter_${String(active.iteration).padStart(2, "0")}`, active.id, "sim");
  const seedRoot = join(simDir, "seeds");
  const dirs = existsSync(seedRoot) && lstatSync(seedRoot).isDirectory()
    ? readdirSync(seedRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(seedRoot, e.name))
    : [];
  const telemetry = scanOutputDir(simDir, Date.now(), [simDir, ...dirs]);
  return {
    running: active.state === "running",
    nodeId: active.node_id,
    executionId: active.id,
    iteration: active.iteration,
    heartbeat: telemetry.heartbeats[0]?.data ?? null,
    livePreviewPath: telemetry.previewImagePaths[0] ?? null,
    updatedAt: telemetry.latestMtimeMs === null ? null : Math.round(telemetry.latestMtimeMs),
  };
}

export async function launchMujocoViewer(
  deps: RunOpsDeps,
  run: WorkflowRunRow,
  params: Omit<RpcParams<"runs/openMujocoViewer">, "runId">,
): Promise<RpcResult<"runs/openMujocoViewer">> {
  const { store, worktrees, artifactsRoot } = deps;
  const project = store.getProject(run.project_id);
  const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
  const row = typeof params.simIterationId === "string" ? store.getSimIteration(params.simIterationId) : undefined;
  if (params.simIterationId && row?.run_id !== run.id) throw new Error("找不到属于当前运行的仿真记录");
  const simId = row?.execution_id ? store.getExecution(row.execution_id)?.node_id : undefined;
  const node = graph.nodes.find(n => simId ? n.id === simId : n.type === "sim.mujoco");
  const manifest = row ? JSON.parse(row.manifest_json) : {};
  const condaEnv = Object.hasOwn(manifest, "condaEnv") ? manifest.condaEnv : node?.config.condaEnv ?? project?.conda_env;
  const condaBin = condaEnv ? (await discoverCondaEnvironments()).condaBin : null;
  if (condaEnv && !condaBin) throw new Error(`找不到 Conda，无法启动配置的环境 ${condaEnv}`);
  const sha = row?.commit_sha ?? await worktrees.getHeadSha(run.worktree_path);
  const targetDir = await worktrees.exportRunSnapshot(run.worktree_path, artifactsRoot(run), sha);
  const xml = typeof params.modelXmlPath === "string" ? resolve(targetDir, params.modelXmlPath) : findFirstMujocoXml(targetDir);
  if (!xml) throw new Error("所选快照中没有找到 MuJoCo MJCF (.xml) 模型文件");
  const xmlPath = realpathSync(xml);
  const rel = relative(realpathSync(targetDir), xmlPath);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel) || !xmlPath.toLowerCase().endsWith(".xml")) {
    throw new Error("模型文件必须位于所选快照中");
  }
  const cmd = condaBin && condaEnv ? condaBin : "python3";
  const args =
    condaBin && condaEnv
      ? ["run", "--no-capture-output", "-n", condaEnv, "python", "-m", "mujoco.viewer", `--mjcf=${xmlPath}`]
      : ["-m", "mujoco.viewer", `--mjcf=${xmlPath}`];
  const child = spawn(cmd, args, { cwd: targetDir, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  deps.trackViewer(run.id, child);
  child.unref();
  return { ok: true, pid: child.pid ?? null, xmlPath, cwd: targetDir };
}

export async function pruneRunArtifacts(
  deps: RunOpsDeps,
  run: WorkflowRunRow,
  params: Omit<RpcParams<"runs/pruneArtifacts">, "runId">,
): Promise<RpcResult<"runs/pruneArtifacts">> {
  const { store, worktrees, artifactsRoot } = deps;
  const keepSnapshots =
    typeof params.keepSnapshots === "number" && Number.isInteger(params.keepSnapshots) && params.keepSnapshots >= 0
      ? params.keepSnapshots
      : 3;
  const removeNonBestVideos = params.removeNonBestVideos !== false;
  const simIterations = store.listSimIterations(run.id);
  const best = resolveRunBestSimCandidate(run, simIterations);
  const root = artifactsRoot(run);
  const snapRoot = join(root, "snapshots");

  let removedSnapshots = 0;
  let removedVideos = 0;
  let reclaimedBytes = 0;
  if (existsSync(snapRoot)) {
    if (realpathSync(snapRoot) !== join(realpathSync(root), "snapshots")) throw new Error("快照目录路径无效");
    const entries = (await readdir(snapRoot, { withFileTypes: true }))
      .filter(e => e.isDirectory() && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(e.name));
    const snapshots = await Promise.all(entries.map(async e => ({
      sha: e.name, time: (await stat(join(snapRoot, e.name))).mtimeMs,
    })));
    snapshots.sort((a, b) => b.time - a.time || a.sha.localeCompare(b.sha));
    for (const snapshot of snapshots.slice(keepSnapshots)) {
      if (snapshot.sha === best?.commitSha) continue;
      reclaimedBytes += await worktrees.cleanupReadOnlySnapshotAsync(join(snapRoot, snapshot.sha));
      removedSnapshots++;
    }
  }

  if (removeNonBestVideos && existsSync(root)) {
    const realRoot = realpathSync(root);
    const videosOf = (row: SimIterationRow): string[] => {
      const manifest = JSON.parse(row.manifest_json);
      const seeds = Array.isArray(manifest?.seedBatch?.seeds) ? manifest.seedBatch.seeds : [];
      return [row.video_path, ...seeds.map((s: { video?: string }) => s.video)].filter((v): v is string => typeof v === "string");
    };
    const bestRow = simIterations.find(row => row.id === best?.simIterationId);
    const protectedVideos = new Set(bestRow ? videosOf(bestRow).filter(v => existsSync(v)).map(v => realpathSync(v)) : []);
    for (const row of simIterations) {
      if (row.id === best?.simIterationId) continue;
      for (const video of new Set(videosOf(row))) {
        if (!existsSync(video) || !lstatSync(video).isFile()) continue;
        const realVideo = realpathSync(video);
        const rel = relative(realRoot, realVideo);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || protectedVideos.has(realVideo)) continue;
        if (!/\.(mp4|webm|mov)$/i.test(realVideo)) continue;
        const bytes = (await stat(realVideo)).size;
        await rm(realVideo);
        reclaimedBytes += bytes;
        removedVideos++;
      }
      const manifest = JSON.parse(row.manifest_json);
      let changed = false;
      if (Array.isArray(manifest?.seedBatch?.seeds)) {
        for (const seed of manifest.seedBatch.seeds) {
          if (seed.video && !existsSync(seed.video)) { seed.video = null; changed = true; }
        }
      }
      const videoPath = row.video_path && existsSync(row.video_path) ? row.video_path : null;
      if (changed || videoPath !== row.video_path) {
        store.db.prepare("UPDATE sim_iterations SET video_path = ?, manifest_json = ? WHERE id = ?")
          .run(videoPath, JSON.stringify(manifest), row.id);
      }
    }
  }

  return { ok: true, removedSnapshots, removedVideos, reclaimedBytes };
}

function findFirstMujocoXml(dir: string, depth = 0): string | null {
  if (depth > 3 || !existsSync(dir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (entry === ".git" || entry === ".simflow" || entry === "node_modules" || entry === "__pycache__") continue;
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isFile() && entry.toLowerCase().endsWith(".xml")) {
      try {
        const head = readFileSync(full, "utf8").slice(0, 512);
        if (head.includes("<mujoco")) return full;
      } catch {
        // ignore
      }
    } else if (st.isDirectory()) {
      subdirs.push(full);
    }
  }
  for (const sub of subdirs) {
    const found = findFirstMujocoXml(sub, depth + 1);
    if (found) return found;
  }
  return null;
}
