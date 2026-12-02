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


export class WorkspaceScopeError extends Error {
  constructor(readonly paths: string[]) {
    super(`任务改动超出负责范围：${paths.join("、")}`);
  }
}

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

  async exportBranch(repo: string, branch: string, sha: string) {
    const git = simpleGit(repo);
    const ref = `refs/heads/${branch}`;
    if (branch.startsWith("-") || branch === "HEAD" || branch.startsWith("simflow/workspace-")) {
      throw new Error("请选择有效的独立分支名称");
    }
    await git.raw(["check-ref-format", ref]);
    try {
      await git.raw(["update-ref", "--no-deref", ref, sha, "0".repeat(sha.length)]);
    } catch (error) {
      const existing = (await git.raw(["for-each-ref", "--format=%(refname) %(objectname)", ref]))
        .split("\n").find(line => line.startsWith(ref + " "));
      if (!existing) throw error;
      if (existing !== ref + " " + sha) throw new Error("分支已存在且指向其他提交，请使用新名称");
    }
    return { branch, sha };
  }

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

  async provisionWorkspaceTree(repoPath: string, workspaceId: string, baseSha: string): Promise<string> {
    const root = await simpleGit(repoPath).revparse(["--show-toplevel"]);
    if (await realpath(root) !== await realpath(repoPath)) throw new Error("请选择 Git 仓库的根目录");
    const path = resolve(this.worktreesBaseDir, workspaceId);
    if (existsSync(join(path, ".git"))) {
      if (await this.getHeadSha(path) !== baseSha) throw new Error(`未完成初始化的工作树需要检查：${path}`);
      return path;
    }
    return (await this.provisionRunWorktree({ repoPath, runId: workspaceId, baseRef: baseSha })).worktreePath;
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
    return this.commitChanges(opts, () => {
      if (!this.store.verifyWorktreeLease(opts.worktreePath, opts.executionId, opts.fencingToken)) {
        throw new Error(`Fencing token ${opts.fencingToken} invalid for execution ${opts.executionId}`);
      }
    });
  }

  async commitWorkspaceChanges(opts: {
    worktreePath: string;
    baseSha: string;
    scope?: string[];
    message: string;
    signal: AbortSignal;
  }): Promise<SnapshotCommitResult> {
    const git = simpleGit(opts.worktreePath);
    const mergeBase = (await git.raw(["merge-base", opts.baseSha, "HEAD"])).trim();
    if (mergeBase !== opts.baseSha) throw new Error("当前分支已脱离分配的基准提交");
    if (opts.scope) {
      const [committed, tracked, untracked] = await Promise.all([
        git.raw(["diff", "--no-renames", "--name-only", "-z", opts.baseSha, "HEAD", "--"]),
        git.raw(["diff", "--no-renames", "--name-only", "-z", "HEAD", "--"]),
        git.raw(["ls-files", "--others", "--exclude-standard", "-z"]),
      ]);
      const staged = await git.raw(["diff", "--cached", "--no-renames", "--name-only", "-z", "--"]);
      const paths = new Set([committed, tracked, staged, untracked].flatMap(output => output.split("\0").filter(Boolean)));
      const outside = [...paths].filter(path => !opts.scope!.some(scope => path === scope || path.startsWith(scope + "/")));
      if (outside.length) throw new WorkspaceScopeError(outside.sort());
    }
    return this.commitChanges(opts);
  }

  async verifyValidationTree(worktreePath: string, sha: string): Promise<void> {
    const git = simpleGit(worktreePath);
    const [head, unstaged, staged] = await Promise.all([
      this.getHeadSha(worktreePath),
      git.raw(["diff", "--no-renames", "--name-only", "-z", "--"]),
      git.raw(["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"]),
    ]);
    if (head !== sha || unstaged || staged) {
      throw new Error("验证命令改变了候选提交或受跟踪的文件。请使用只检查候选的验证命令。");
    }
  }

  async getCurrentBranch(worktreePath: string): Promise<string | null> {
    const branch = (await simpleGit(worktreePath).revparse(["--abbrev-ref", "HEAD"])).trim();
    return branch === "HEAD" ? null : branch;
  }

  private async commitChanges(
    opts: { worktreePath: string; message: string; signal?: AbortSignal },
    verifyFence?: () => void,
  ): Promise<SnapshotCommitResult> {
    opts.signal?.throwIfAborted();
    verifyFence?.();
    const git = simpleGit(opts.worktreePath);
    const parentSha = (await git.revparse(["HEAD"])).trim();
    const status = await git.status();

    const changedFiles = [
      ...status.modified,
      ...status.created,
      ...status.deleted,
      ...status.not_added.filter(path => !path.startsWith(".simflow/runs/")),
      ...status.conflicted,
      ...status.staged,
      ...status.renamed.map((r) => r.to),
    ].filter((f) => !f.startsWith(".simflow/") && f !== ".simflow");

    if (changedFiles.length === 0) {
      return { parentSha, commitSha: parentSha, changedFiles: [], emptyDiff: true };
    }

    opts.signal?.throwIfAborted();
    await git.raw(["add", "-A", "--", ".", ":(exclude).simflow"]);
    // Re-check fencing token right before finalizing commit
    verifyFence?.();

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

  async withEvaluationTree<T>(repo: string, workspaceId: string, evalId: string, sha: string, run: (cwd: string) => Promise<T>) {
    const path = join(this.worktreesBaseDir, `workspace-${workspaceId}-eval-${evalId}`);
    const git = simpleGit(repo);
    await git.raw(["worktree", "add", "--detach", path, sha]);
    try { return await run(path); }
    finally { await git.raw(["worktree", "remove", "--force", path]); }
  }

  async retainWorkspaceCommits(repo: string, workspaceId: string, commits: string[]) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspaceId)) {
      throw new Error("无效的开发工作台 ID");
    }
    const git = simpleGit(repo);
    for (const sha of new Set(commits)) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error("无效的工作台提交");
      await git.raw(["update-ref", `refs/simflow/workspaces/${workspaceId}/${sha}`, sha]);
    }
  }

  async releaseWorkspace(repo: string, workspaceId: string, commits: string[], mode: "merged" | "delete" | "interrupted-evaluations" | { keepCandidate: string | null } = "merged") {
    await this.retainWorkspaceCommits(repo, workspaceId, commits);
    const git = simpleGit(repo);
    const prefix = `workspace-${workspaceId}`;
    const owned = new RegExp(`^${prefix}(?:-writer-[a-f0-9]{20}|-(?:candidate|eval)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$`);
    const shouldRelease = (name: string) => {
      if (!owned.test(name)) return false;
      if (mode === "interrupted-evaluations") return name.startsWith(prefix + "-eval-");
      if (typeof mode === "string") return true;
      return name.startsWith(prefix + "-candidate-") && (!mode.keepCandidate || name !== basename(mode.keepCandidate));
    };
    const base = await realpath(this.worktreesBaseDir);
    const listed = await git.raw(["worktree", "list", "--porcelain", "-z"]);
    for (const block of listed.split("\0\0")) {
      const fields = block.split("\0");
      const path = fields.find(field => field.startsWith("worktree "))?.slice(9);
      if (!path || dirname(path) !== base || !shouldRelease(basename(path))) continue;
      const evaluation = basename(path).startsWith(prefix + "-eval-");
      if (!fields.includes(evaluation ? "detached" : `branch refs/heads/simflow/${basename(path)}`)) throw new Error(`工作树分支已变化：${path}`);
      if (await realpath(path) !== path) throw new Error("工作树路径包含符号链接");
      let force = mode === "delete" || evaluation;
      if (mode === "merged" && !evaluation) {
        const tree = simpleGit(path);
        const head = (await tree.revparse(["HEAD"])).trim();
        if (!commits.includes(head)) await this.retainWorkspaceCommits(repo, workspaceId, [head]);
        if ((await tree.raw(["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"])).trim())
          throw new Error(`工作树包含未提交的受跟踪改动：${path}`);
        force = true;
      }
      await git.raw(["worktree", "remove", ...(force ? ["--force"] : []), path]);
    }
    const branches = await git.raw(["for-each-ref", "--format=%(refname)", "refs/heads/simflow/"]);
    for (const ref of branches.trim().split("\n")) {
      const name = ref.slice("refs/heads/simflow/".length);
      if (!name.startsWith(prefix + "-eval-") && shouldRelease(name)) await git.raw(["branch", "-D", "--", `simflow/${name}`]);
    }
    if (mode === "delete") {
      const namespace = `refs/simflow/workspaces/${workspaceId}/`;
      const refs = await git.raw(["for-each-ref", "--format=%(refname)", namespace]);
      for (const ref of refs.trim().split("\n").filter(ref => ref.startsWith(namespace))) await git.raw(["update-ref", "-d", ref]);
    }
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
