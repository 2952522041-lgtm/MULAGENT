import { SnapshotManager, chmodRecursiveWritableAsync } from "./snapshots.js";
import { getDiffBetween, getStructuredDiff, previewMerge, mergeToTarget } from "./git-diff.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import simpleGit from "simple-git";
import type { SimFlowStore } from "@simflow/db";
export type { DiffFileSummary, StructuredDiffResult, MergePreviewResult, MergeToTargetResult } from "./git-diff.js";


export interface WorktreeProvisionResult {
  worktreePath: string;
  branchName: string;
  baseSha: string;
}

export interface SnapshotCommitResult {
  parentSha: string;
  commitSha: string;
  changedFiles: string[];
  emptyDiff: boolean;
}

/**
 * External Git Worktree Manager + Fencing-Token Write Lease Guard (§3.2):
 * - Places worktrees outside the user's repo in app data dir (`~/.simflow/worktrees/...`)
 * - Enforces SQLite fencing_token lease before any commit/snapshot
 * - Never blindly steals an expired lease until old writer process exit is verified
 * - Non-destructive rollback via new candidate branch/worktree
 * - Physical read-only snapshot export (`git archive` + `chmod a-w`) for Reviewer / Architect
 */
export class WorktreeManager extends SnapshotManager {
  readonly getDiffBetween = getDiffBetween;
  readonly getStructuredDiff = getStructuredDiff;
  readonly previewMerge = previewMerge;
  private readonly targetMerges = new Map<string, ReturnType<typeof mergeToTarget>>();

  async mergeToTarget(options: Parameters<typeof mergeToTarget>[0]) {
    const repo = await realpath(options.repoPath);
    const previous = this.targetMerges.get(repo);
    const job = Promise.resolve(previous).catch(() => {}).then(() => mergeToTarget(options));
    this.targetMerges.set(repo, job);
    try { return await job; }
    finally { if (this.targetMerges.get(repo) === job) this.targetMerges.delete(repo); }
  }
  private readonly worktreesBaseDir: string;
  private readonly discussionLocks = new Map<string, Promise<unknown>>();
  constructor(
    private readonly store: SimFlowStore,
    baseDir?: string
  ) {
    super();
    this.worktreesBaseDir = baseDir ?? join(homedir(), ".simflow", "worktrees");
    mkdirSync(this.worktreesBaseDir, { recursive: true });
  }

  async provisionRunWorktree(opts: {
    repoPath: string;
    runId: string;
    baseRef?: string;
  }): Promise<WorktreeProvisionResult> {
    const git = simpleGit(opts.repoPath);
    const isRepo = await git.checkIsRepo().catch(() => false);
    if (!isRepo) {
      throw new Error("所选目录不是 Git 仓库，请先在该目录初始化 Git 并至少创建一次提交后再试。");
    }
    const baseRef = opts.baseRef ?? "HEAD";
    let baseSha: string;
    try {
      baseSha = (await git.revparse(["--verify", `${baseRef}^{commit}`])).trim();
    } catch {
      throw new Error(
        baseRef === "HEAD"
          ? "所选 Git 仓库尚无任何提交（HEAD 不存在），无法创建隔离工作树。请先创建一次初始提交（如 git commit --allow-empty -m 'init'）后重试。"
          : `无法解析基准引用 ${baseRef} 对应的提交。`
      );
    }
    const branchName = `simflow/${opts.runId}`;
    const worktreePath = resolve(this.worktreesBaseDir, opts.runId);
    mkdirSync(resolve(worktreePath, ".."), { recursive: true });

    await git.raw(["worktree", "add", "-b", branchName, worktreePath, baseSha]);
    return { worktreePath, branchName, baseSha };
  }

  /**
   * Group discussion can use tools while the workflow writer owns the run directory.
   * Reuses a single detached worktree per namespace via `git checkout --detach <sha>` (OPT-10)
   * instead of accumulating one worktree directory per commit SHA.
   */
  async discussionWorktree(runId: string, runWorktree: string): Promise<string> {
    const prev = this.discussionLocks.get(runId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const sha = await this.getHeadSha(runWorktree);
      const path = join(this.worktreesBaseDir, `${runId}-room`, "workspace");
      if (!existsSync(join(path, ".git"))) {
        await mkdir(dirname(path), { recursive: true });
        await simpleGit(runWorktree).raw(["worktree", "add", "--detach", path, sha]);
      } else {
        const wtGit = simpleGit(path);
        const currentSha = await wtGit.revparse(["HEAD"]).then((s) => s.trim()).catch(() => "");
        if (currentSha !== sha) {
          await wtGit.raw(["checkout", "--force", "--detach", sha]);
          await wtGit.raw(["clean", "-fd"]).catch(() => {});
        }
      }
      return path;
    });
    this.discussionLocks.set(runId, next);
    try {
      return await next;
    } finally {
      if (this.discussionLocks.get(runId) === next) {
        this.discussionLocks.delete(runId);
      }
    }
  }

  /**
   * Acquires exclusive worktree write lease. If expired, invokes `confirmOldWriterExited` first (§3.2).
   */
  async exportRunSnapshot(worktree: string, artifactsRoot: string, sha: string): Promise<string> {
    const repo = resolve(artifactsRoot, "../../..");
    let dir = await realpath(repo);
    const parts = relative(repo, join(artifactsRoot, "snapshots")).split(sep);
    for (const part of parts) {
      dir = join(dir, part);
      const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && !info.isDirectory()) throw new Error("快照根目录无效");
    }
    return this.exportReadOnlySnapshotAsync(worktree, sha, join(dir, sha));
  }

  writerWorktreePath(runId: string, nodeId: string): string {
    const key = createHash("sha256").update(nodeId).digest("hex").slice(0, 20);
    return join(this.worktreesBaseDir, `${runId}-writer-${key}`);
  }

  async writerWorktree(runId: string, nodeId: string, mainTree: string, inputSha?: string): Promise<string> {
    const sha = inputSha ?? await this.getHeadSha(mainTree);
    if (!await this.verifyCommitExists(mainTree, sha)) throw new Error("分支输入缺少有效的提交");
    const key = createHash("sha256").update(nodeId).digest("hex").slice(0, 20);
    const path = this.writerWorktreePath(runId, nodeId);
    const branch = `simflow/${runId}-writer-${key}`;
    if (!existsSync(join(path, ".git"))) {
      await simpleGit(mainTree).raw(["worktree", "add", "-B", branch, path, sha]);
    } else if (await this.getHeadSha(path) !== sha) {
      const git = simpleGit(path);
      if (!(await git.status()).isClean()) throw new Error(`写分支有未提交改动，请检查 ${path}`);
      await git.raw(["checkout", "-B", branch, sha]);
    }
    return path;
  }

  async combineCommits(repoPath: string, commits: string[]): Promise<string> {
    const shas = [...new Set(commits)];
    if (!shas.length) return this.getHeadSha(repoPath);
    const git = simpleGit(repoPath);
    let result = shas[0]!;
    for (const sha of shas.slice(1)) {
      const base = (await git.raw(["merge-base", result, sha])).trim();
      if (base === sha) continue;
      if (base === result) { result = sha; continue; }
      // Conflicts fail before any worktree or ref changes.
      const tree = (await git.raw(["merge-tree", "--write-tree", result, sha])).trim();
      result = (await git.raw(["commit-tree", tree, "-p", result, "-p", sha, "-m", "SimFlow: join workflow branches"])).trim();
    }
    return result;
  }

  private readonly publishing = new Map<string, Promise<void>>();
  async publishBranchResult(mainTree: string, sha: string, signal: AbortSignal): Promise<void> {
    const previous = this.publishing.get(mainTree) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(async () => {
      const git = simpleGit(mainTree);
      const combined = await this.combineCommits(mainTree, [await this.getHeadSha(mainTree), sha]);
      signal.throwIfAborted();
      await git.raw(["merge", "--ff-only", combined]);
    });
    this.publishing.set(mainTree, job);
    try { await job; }
    finally { if (this.publishing.get(mainTree) === job) this.publishing.delete(mainTree); }
  }

  async acquireLease(opts: {
    worktreePath: string;
    executionId: string;
    ttlMs?: number;
    confirmOldWriterExited?: (oldExecutionId: string) => Promise<boolean>;
  }): Promise<{ ok: true; fencingToken: number } | { ok: false; reason: string }> {
    const first = this.store.acquireWorktreeLease(opts.worktreePath, opts.executionId, opts.ttlMs);
    if (first.acquired && first.fencingToken !== undefined) {
      return { ok: true, fencingToken: first.fencingToken };
    }

    if (first.expiredOwner && opts.confirmOldWriterExited) {
      const exited = await opts.confirmOldWriterExited(first.expiredOwner);
      if (!exited) {
        return {
          ok: false,
          reason: `旧写锁持有者 (${first.expiredOwner}) 租约已过期但尚未确认进程退出，拒绝抢锁并暂停 Run。`,
        };
      }
      this.store.releaseWorktreeLease(opts.worktreePath, first.expiredOwner);
      const retry = this.store.acquireWorktreeLease(opts.worktreePath, opts.executionId, opts.ttlMs);
      if (retry.acquired && retry.fencingToken !== undefined) {
        return { ok: true, fencingToken: retry.fencingToken };
      }
    }

    return {
      ok: false,
      reason: `工作树写锁正由 ${first.currentOwner ?? "unknown"} 持有，需等待释放。`,
    };
  }

  /**
   * Stages changed source files (excluding `.simflow/` artifacts), commits snapshot verifying fencingToken (§3.2).
   */
  async commitSnapshot(opts: {
    worktreePath: string;
    executionId: string;
    fencingToken: number;
    message: string;
    signal?: AbortSignal;
  }): Promise<SnapshotCommitResult> {
    opts.signal?.throwIfAborted();
    if (!this.store.verifyWorktreeLease(opts.worktreePath, opts.executionId, opts.fencingToken)) {
      throw new Error(`Fencing token ${opts.fencingToken} invalid for execution ${opts.executionId}`);
    }

    const git = simpleGit(opts.worktreePath);
    const parentSha = (await git.revparse(["HEAD"])).trim();
    const status = await git.status();

    const changedFiles = [
      ...status.modified,
      ...status.created,
      ...status.deleted,
      ...status.not_added.filter(path => !path.startsWith(".simflow/runs/")),
      ...status.conflicted,
      ...status.renamed.map((r) => r.to),
    ].filter((f) => !f.startsWith(".simflow/") && f !== ".simflow");

    if (changedFiles.length === 0) {
      return { parentSha, commitSha: parentSha, changedFiles: [], emptyDiff: true };
    }

    opts.signal?.throwIfAborted();
    await git.raw(["add", "-A", "--", ".", ":(exclude).simflow"]);
    // Re-check fencing token right before finalizing commit
    if (!this.store.verifyWorktreeLease(opts.worktreePath, opts.executionId, opts.fencingToken)) {
      throw new Error(`Fencing token ${opts.fencingToken} lost before commit`);
    }

    opts.signal?.throwIfAborted();
    await git.commit(opts.message, undefined, {
      "--no-verify": null,
    });
    const commitSha = (await git.revparse(["HEAD"])).trim();
    return { parentSha, commitSha, changedFiles, emptyDiff: false };
  }

  async getHeadSha(worktreePath: string): Promise<string> {
    return (await simpleGit(worktreePath).revparse(["HEAD"])).trim();
  }

  async verifyCommitExists(repoPath: string, sha: string): Promise<boolean> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return false;
    try {
      const resolved = (await simpleGit(repoPath).revparse(["--verify", `${sha}^{commit}`])).trim();
      return resolved.toLowerCase() === sha.toLowerCase();
    } catch {
      return false;
    }
  }

  /**
   * Non-destructive rollback to historical best candidate SHA (§3.2):
   * Creates a fresh candidate branch & worktree without touching existing dirty worktree!
   */
  async createCandidateFromSha(opts: {
    repoPath: string;
    sourceRunId: string;
    targetSha: string;
    candidateLabel: string;
  }): Promise<WorktreeProvisionResult> {
    const git = simpleGit(opts.repoPath);
    const safeLabel = opts.candidateLabel.replace(/[^a-zA-Z0-9_-]/g, "-");
    const branchName = `simflow/${opts.sourceRunId}-${safeLabel}`;
    const worktreePath = resolve(this.worktreesBaseDir, `${opts.sourceRunId}-${safeLabel}`);
    await git.raw(["worktree", "add", "-b", branchName, worktreePath, opts.targetSha]);
    return { worktreePath, branchName, baseSha: opts.targetSha };
  }

  /**
   * Removes all Git worktrees associated with a run (main, discussion, candidate branches)
   * and prunes Git worktree metadata (OPT-10).
   */
  async removeRunWorktrees(repoPath: string, runId: string, mainWorktreePath?: string): Promise<string[]> {
    const base = await realpath(this.worktreesBaseDir);
    if (runId !== basename(runId) || !runId || (mainWorktreePath && resolve(mainWorktreePath) !== join(this.worktreesBaseDir, runId))) {
      throw new Error("运行工作树不在受管目录内");
    }
    const git = simpleGit(repoPath);
    const raw = await git.raw(["worktree", "list", "--porcelain", "-z"]);
    const paths = raw.split("\0").filter(s => s.startsWith("worktree ")).map(s => s.slice(9));
    const belongs = (path: string) => {
      const top = relative(base, path).split(sep)[0];
      return top === runId || top?.startsWith(runId + "-");
    };
    const removed: string[] = [];
    for (const path of paths.filter(belongs)) {
      if (!existsSync(path)) continue;
      if (await realpath(path) !== path) throw new Error("工作树路径包含符号链接");
      await git.raw(["worktree", "remove", "--force", path]);
      removed.push(path);
    }
    await git.raw(["worktree", "prune"]);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const path = join(base, entry.name);
      if (!belongs(path)) continue;
      if (entry.isDirectory()) await chmodRecursiveWritableAsync(path);
      await rm(path, { recursive: true, force: true });
    }
    return removed;
  }
}
