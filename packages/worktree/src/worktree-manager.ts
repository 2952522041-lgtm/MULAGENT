import { SnapshotManager } from "./snapshots.js";
import { getStructuredDiff, worktreeTreeSha, previewMerge, mergeToTarget, type LiveTreeCache } from "./git-diff.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import simpleGit from "simple-git";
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

export class WorktreeManager extends SnapshotManager {
  private readonly diffCache: LiveTreeCache = new Map();
  worktreeTreeSha(cwd: string, reuseUnchanged = false) {
    return worktreeTreeSha(cwd, reuseUnchanged ? this.diffCache : undefined);
  }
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

  async exportWorkspaceTree(cwd: string, branch: string) {
    const git = simpleGit(cwd);
    const head = await this.getHeadSha(cwd);
    const tree = await worktreeTreeSha(cwd);
    if ((await git.revparse([head + "^{tree}"])).trim() === tree) return this.exportBranch(cwd, branch, head);
    const ref = "refs/heads/" + branch;
    await git.raw(["check-ref-format", ref]);
    // Retrying an export of the same uncommitted tree reuses its original commit.
    const existing = await git.raw(["for-each-ref", "--format=%(refname) %(objectname) %(parent) %(tree)", ref]);
    for (const row of existing.trim().split("\n")) {
      const [name, sha, parent, existingTree] = row.split(" ");
      if (name === ref && parent === head && existingTree === tree && sha) return this.exportBranch(cwd, branch, sha);
    }
    const sha = (await git.raw(["commit-tree", tree, "-p", head, "-m", "SimFlow: export Solo worktree"])).trim();
    return this.exportBranch(cwd, branch, sha);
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
  constructor(baseDir?: string) {
    super();
    this.worktreesBaseDir = baseDir ?? join(homedir(), ".simflow", "worktrees");
    mkdirSync(this.worktreesBaseDir, { recursive: true });
  }

  async provisionWorkspaceTree(repoPath: string, workspaceId: string, baseSha: string): Promise<string> {
    const root = await simpleGit(repoPath).revparse(["--show-toplevel"]);
    if (await realpath(root) !== await realpath(repoPath)) throw new Error("请选择 Git 仓库的根目录");
    const path = resolve(this.worktreesBaseDir, workspaceId);
    if (existsSync(join(path, ".git"))) {
      if (await this.getHeadSha(path) !== baseSha) throw new Error(`未完成初始化的工作树需要检查：${path}`);
      return path;
    }
    await simpleGit(repoPath).raw(["worktree", "add", "-b", `simflow/${workspaceId}`, path, baseSha]);
    return path;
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
      result = (await git.raw(["commit-tree", tree, "-p", result, "-p", sha, "-m", "SimFlow: join workspace branches"])).trim();
    }
    return result;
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

  async isCleanAt(worktreePath: string, sha: string): Promise<boolean> {
    const git = simpleGit(worktreePath);
    const [head, status] = await Promise.all([this.getHeadSha(worktreePath), git.status(["--untracked-files=all", "--", ".", ":(exclude).simflow"])]);
    return head === sha && status.isClean();
  }

  async getCurrentBranch(worktreePath: string): Promise<string | null> {
    const branch = (await simpleGit(worktreePath).revparse(["--abbrev-ref", "HEAD"])).trim();
    return branch === "HEAD" ? null : branch;
  }

  private async commitChanges(
    opts: { worktreePath: string; message: string; signal?: AbortSignal },
  ): Promise<SnapshotCommitResult> {
    opts.signal?.throwIfAborted();
    const git = simpleGit(opts.worktreePath);
    const parentSha = (await git.revparse(["HEAD"])).trim();
    const status = await git.status();

    const changedFiles = [
      ...status.modified,
      ...status.created,
      ...status.deleted,
      ...status.not_added,
      ...status.conflicted,
      ...status.staged,
      ...status.renamed.map((r) => r.to),
    ].filter((f) => !f.startsWith(".simflow/") && f !== ".simflow");

    if (changedFiles.length === 0) {
      return { parentSha, commitSha: parentSha, changedFiles: [], emptyDiff: true };
    }

    opts.signal?.throwIfAborted();
    await git.raw(["add", "-A", "--", ".", ":(exclude).simflow"]);

    opts.signal?.throwIfAborted();
    await git.raw(["commit", "--no-verify", "--only", "-m", opts.message, "--", ".", ":(exclude).simflow"]);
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

  async releaseWorkspace(repo: string, workspaceId: string, commits: string[], mode: "merged" | "delete" | { keepCandidate: string | null } = "merged") {
    await this.retainWorkspaceCommits(repo, workspaceId, commits);
    const git = simpleGit(repo);
    const prefix = `workspace-${workspaceId}`;
    const owned = new RegExp(`^${prefix}(?:-writer-[a-f0-9]{20}|-(?:candidate|eval)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$`);
    const shouldRelease = (name: string) => {
      if (!owned.test(name)) return false;
      if (typeof mode === "string") return true;
      return name.startsWith(prefix + "-candidate-") && (!mode.keepCandidate || name !== basename(mode.keepCandidate));
    };
    const base = await realpath(this.worktreesBaseDir);
    const commonDirectory = await realpath(await git.revparse(["--path-format=absolute", "--git-common-dir"]));
    const listed = await git.raw(["worktree", "list", "--porcelain", "-z"]);
    for (const block of listed.split("\0\0")) {
      const fields = block.split("\0");
      const path = fields.find(field => field.startsWith("worktree "))?.slice(9);
      if (!path || dirname(path) !== base || !shouldRelease(basename(path))) continue;
      const legacyDetached = basename(path).startsWith(prefix + "-eval-");
      if (mode !== "delete" && !fields.includes(legacyDetached ? "detached" : `branch refs/heads/simflow/${basename(path)}`)) throw new Error(`工作树分支已变化：${path}`);
      const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!entry) {
        if (!fields.some(field => field.startsWith("prunable"))) throw new Error(`工作树目录已变化，请重试：${path}`);
        await git.raw(["worktree", "remove", "--force", path]);
        continue;
      }
      if (!entry.isDirectory() || await realpath(path) !== path) throw new Error("工作树路径包含符号链接");
      const local = simpleGit(path);
      const [root, common] = await Promise.all([
        local.revparse(["--show-toplevel"]), local.revparse(["--path-format=absolute", "--git-common-dir"]),
      ]);
      if (await realpath(root) !== path || await realpath(common) !== commonDirectory) {
        throw new Error(`工作树目录不再属于项目仓库：${path}`);
      }
      let force = mode === "delete" || legacyDetached;
      if (mode !== "delete" && !legacyDetached) {
        if (mode === "merged") {
          const head = (await local.revparse(["HEAD"])).trim();
          if (!commits.includes(head)) await this.retainWorkspaceCommits(repo, workspaceId, [head]);
        }
        if ((await local.raw(["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"])).trim())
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
}
