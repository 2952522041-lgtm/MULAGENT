import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ShellCheckRunner } from "@simflow/adapters";
import type { SimFlowStore } from "@simflow/db";
import type { WorkspaceEval } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";

async function readArtifact(root: string, requested: string, limit: number) {
  const path = resolve(root, requested);
  const rel = relative(root, path);
  if (!rel || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel) || await realpath(path) !== path) {
    throw new Error("评测产物路径超出本轮输出目录");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("评测产物过大或文件类型无效");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await file.read(buffer, offset, stat.size - offset, offset);
      if (!bytesRead) throw new Error("读取期间评测产物发生变化");
      offset += bytesRead;
    }
    return buffer;
  } finally { await file.close(); }
}

export class WorkspaceEvaluations {
  private readonly active = new Map<string, { key: string; promise: Promise<WorkspaceEval> }>();

  constructor(private readonly db: SimFlowStore["workspace"], private readonly dataDir: string,
    private readonly worktrees: WorktreeManager, private readonly checks: ShellCheckRunner,
    private readonly changed: (workspaceId: string) => void) {}

  private root(result: WorkspaceEval) { return resolve(this.dataDir, "workspace-artifacts", result.workspaceId, "evaluations", result.id); }

  async image(result: WorkspaceEval, index: number) {
    const image = result.images[index];
    if (!image) throw new Error("没有此评测图像");
    const data = await readArtifact(this.root(result), image, 4 * 1024 * 1024);
    if (!data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("评测图像需要 PNG 格式");
    return data;
  }

  async feedback(workspaceId: string) {
    const results = this.db.evaluations(workspaceId);
    const last = results.at(-1);
    if (!last) return { text: "", images: [] };
    const comparable = results.filter(row => row.status === "completed" && row.config.command === last.config.command &&
      row.config.metric === last.config.metric && row.config.direction === last.config.direction);
    const best = comparable.reduce<WorkspaceEval | undefined>((prior, next) => {
      if (!prior) return next;
      const delta = next.metrics[last.config.metric]! - prior.metrics[last.config.metric]!;
      return (last.config.direction === "minimize" ? delta < 0 : delta > 0) ? next : prior;
    }, undefined);
    const images: string[] = [];
    for (let index = 0; index < last.images.length; index++) {
      try { await this.image(last, index); images.push(join(this.root(last), last.images[index]!)); }
      catch { /* Removed images leave the numeric feedback available. */ }
    }
    return { text: JSON.stringify({ latest: { sha: last.sha, metrics: last.metrics, status: last.status, error: last.error },
      metric: last.config.metric, direction: last.config.direction, best: best && { sha: best.sha, value: best.metrics[last.config.metric] } }), images };
  }

  pending(workspaceId: string) { return this.active.get(workspaceId)?.promise; }

  settle() { return Promise.allSettled([...this.active.values()].map(record => record.promise)); }

  run(workspaceId: string, sha: string, config: WorkspaceEval["config"], repo: string, timeoutSeconds: number, signal: AbortSignal) {
    const existing = this.active.get(workspaceId);
    const key = JSON.stringify([sha, config.command, config.metric, config.direction]);
    if (existing) {
      if (existing.key !== key) throw new Error("另一项候选评测正在执行");
      return existing.promise;
    }
    const result: WorkspaceEval = { id: randomUUID(), workspaceId, sha, config, startedAt: Date.now(), endedAt: null,
      status: "running", metrics: {}, images: [], error: null };
    const promise = this.execute(result, repo, timeoutSeconds, signal).finally(() => this.active.delete(workspaceId));
    this.active.set(workspaceId, { key, promise });
    return promise;
  }

  private async execute(result: WorkspaceEval, repo: string, timeoutSeconds: number, signal: AbortSignal) {
    this.db.saveEvaluation(result);
    this.changed(result.workspaceId);
    try {
      const root = this.root(result);
      await mkdir(root, { recursive: true });
      await this.worktrees.retainWorkspaceCommits(repo, result.workspaceId, [result.sha]);
      await this.worktrees.withEvaluationTree(repo, result.workspaceId, result.id, result.sha, async cwd => {
        const { check, diagnostics } = await this.checks.run({ cwd, outDir: root, command: result.config.command, timeoutSeconds, signal });
        if (!check.passed) throw new Error([diagnostics, check.stderrTail, check.stdoutTail].filter(Boolean).join("\n"));
      });
      const report = JSON.parse((await readArtifact(root, "metrics.json", 1024 * 1024)).toString("utf8"));
      if (report?.exploded === true || (report?.status && !["completed", "passed"].includes(report.status))) throw new Error("评测报告标记为失败");
      const metrics = Object.fromEntries(Object.entries(report?.metrics ?? report).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;
      if (!Object.hasOwn(metrics, result.config.metric)) throw new Error(`缺少数值指标 ${result.config.metric}`);
      const plots = report.artifacts?.plots ?? [];
      const frames = report.artifacts?.keyframes ?? [];
      if (!Array.isArray(plots) || !Array.isArray(frames)) throw new Error("plots 和 keyframes 必须为数组");
      const files = [...new Set([...plots.slice(0, 1), ...frames, ...plots.slice(1)])].slice(0, 5);
      result.images = files.map(file => {
        if (typeof file !== "string") throw new Error("无效的图像路径");
        return relative(root, resolve(root, file));
      });
      for (let i = 0; i < result.images.length; i++) await this.image(result, i);
      result.metrics = metrics;
      result.status = "completed";
    } catch (error) {
      result.images = [];
      result.status = signal.aborted ? "interrupted" : "failed";
      result.error = error instanceof Error ? error.message.slice(0, 8000) : String(error);
    } finally {
      result.endedAt = Date.now();
      this.db.saveEvaluation(result);
      this.changed(result.workspaceId);
    }
    return result;
  }
}
