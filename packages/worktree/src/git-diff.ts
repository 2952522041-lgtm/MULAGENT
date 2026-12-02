import { copyFile, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import simpleGit from "simple-git";

const execFileAsync = promisify(execFile);
export interface DiffFileSummary {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
  status: string;
}

export interface StructuredDiffResult {
  fromSha: string;
  toSha: string;
  files: DiffFileSummary[];
  totalAdditions: number;
  totalDeletions: number;
  patch: string;
  truncated: boolean;
  nextOffset?: number;
}

export interface MergePreviewResult {
  canFastForward: boolean;
  cleanWorktree: boolean;
  dirtyFiles: string[];
  targetBranch: string;
  targetHeadSha: string;
  sourceSha: string;
  hasConflicts: boolean;
  conflictFiles: string[];
  conflictDetail: string;
  affectedFiles: DiffFileSummary[];
  alreadyMerged: boolean;
}

export interface MergeToTargetResult {
  merged: boolean;
  alreadyMerged: boolean;
  mergeCommitSha: string;
  targetBranch: string;
  affectedFiles: DiffFileSummary[];
}

async function readPatch(cwd: string, args: string[], limit: number, offset?: number): Promise<{ patch: string; truncated: boolean; nextOffset?: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let skip = offset ?? 0;
    let followingByte = 0;
    let truncated = false;
    let errorText = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (skip > 0) {
        const skipped = Math.min(skip, chunk.length);
        skip -= skipped;
        chunk = chunk.subarray(skipped);
        if (!chunk.length) return;
      }
      const remaining = limit - bytes;
      chunks.push(chunk.subarray(0, remaining));
      bytes += Math.min(remaining, chunk.length);
      if (chunk.length > remaining) {
        truncated = true;
        followingByte = chunk[remaining]!;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { errorText = (errorText + chunk.toString()).slice(-4000); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0 && !truncated) return reject(new Error(errorText || "Git Diff 读取失败"));
      const buffer = Buffer.concat(chunks);
      if (offset !== undefined && truncated) {
        // Leave an incomplete final UTF-8 character for the next page.
        let end = buffer.length;
        if ((followingByte & 0xc0) === 0x80) {
          while (end > 0 && (buffer[end - 1]! & 0xc0) === 0x80) end--;
          if (end > 0) end--;
          if (!end) end = buffer.length;
        }
        resolve({ patch: buffer.toString("utf8", 0, end), truncated, nextOffset: offset + end });
        return;
      }
      const patch = buffer.toString("utf8");
      resolve({ patch: truncated ? patch + "\n\n… [已达到 Diff 预览大小上限]" : patch, truncated });
    });
  });
}

export type LiveTreeCache = Map<string, { fingerprint: string; tree: string }>;

// A porcelain v2 record includes index blob IDs and modes, but unstaged content has no ID yet.
// Include file identity and nanosecond change times so consecutive edits to a dirty path are visible.
async function dirtyFingerprint(cwd: string, status: string, changes: string[]) {
  const hash = createHash("sha256").update(status);
  for (const row of changes) {
    const path = row.startsWith("? ") ? row.slice(2) : /^1 \S+ N\.\.\. (?:\S+ ){5}([\s\S]+)$/.exec(row)?.[1];
    if (!path) return; // Submodules and conflicts need Git's full snapshot semantics.
    const stat = await lstat(join(cwd, path), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return undefined;
    });
    if (stat?.isDirectory()) return;
    hash.update(stat ? `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}\0` : "missing\0");
  }
  return hash.digest("hex");
}

/** Snapshot the visible worktree without touching its index, branch or files. */
export async function worktreeTreeSha(cwd: string, cache?: LiveTreeCache): Promise<string> {
  const git = simpleGit({ baseDir: cwd, trimmed: false });
  const paths = ["--", ".", ":(exclude).simflow"];
  const status = await git.raw(["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "-z", "--untracked-files=all", ...paths]);
  const changes = status.split("\0").filter(row => row && !row.startsWith("# "));
  if (!changes.length) return (await git.revparse(["HEAD^{tree}"])).trim();
  const fingerprint = cache && await dirtyFingerprint(cwd, status, changes);
  const cached = cache?.get(cwd);
  if (cached && fingerprint === cached.fingerprint) return cached.tree;
  const dir = await mkdtemp(join(tmpdir(), "simflow-live-index-"));
  const index = join(dir, "index");
  try {
    const original = (await git.raw(["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
    // Copy the real index to retain force-added files, sparse entries and staged renames.
    await copyFile(original, index);
    const opts = { cwd, env: { ...process.env, GIT_INDEX_FILE: index } };
    await execFileAsync("git", ["-c", "core.hooksPath=" + devNull, "reset", "-q", "HEAD", "--", ".simflow"], opts);
    await execFileAsync("git", ["-c", "core.hooksPath=" + devNull, "-c", "core.splitIndex=false", "add", "-A", ...paths], opts);
    const tree = (await execFileAsync("git", ["write-tree"], opts)).stdout.trim();
    if (cache && fingerprint) {
      // Bound the cache across workspaces opened during a long-lived daemon session.
      if (!cache.has(cwd) && cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(cwd, { fingerprint, tree });
    }
    return tree;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function getStructuredDiff(opts: {
  worktreePath: string;
  fromSha: string;
  toSha: string;
  filePath?: string;
  maxBytes?: number;
  offset?: number;
}): Promise<StructuredDiffResult> {
  const git = simpleGit({ baseDir: opts.worktreePath, trimmed: false });
  const maxBytes = opts.maxBytes ?? 200_000;
  const range = [opts.fromSha, opts.toSha];
  const pathArgs = ["--", "."];
  const [numstat, statuses] = await Promise.all(
    ["--numstat", "--name-status"].map(flag => git.raw(["diff", "--find-renames", flag, "-z", ...range, ...pathArgs])),
  ) as [string, string];
  const statusByPath = new Map<string, string>();
  const previousPath = new Map<string, string>();
  const names = statuses.split("\0");
  for (let i = 0; names[i];) {
    const status = names[i++]![0]!;
    const first = names[i++]!;
    const path = status === "R" || status === "C" ? names[i++]! : first;
    if (path !== first) previousPath.set(path, first);
    statusByPath.set(path, status);
  }
  const entries = numstat.split("\0");
  const files: DiffFileSummary[] = [];
  for (let i = 0; entries[i];) {
    const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(entries[i++]!);
    if (!record) throw new Error("Git Diff 文件统计格式不正确");
    let path = record[3]!;
    if (!path) { i++; path = entries[i++]!; } // Rename records carry the old and new paths separately.
    if (opts.filePath && opts.filePath !== path) continue;
    const binary = record[1] === "-" || record[2] === "-";
    files.push({ path, additions: binary ? 0 : Number(record[1]), deletions: binary ? 0 : Number(record[2]),
      binary, status: statusByPath.get(path) ?? "M" });
  }

  files.sort((a, b) => Number(a.binary) - Number(b.binary) || (b.additions + b.deletions) - (a.additions + a.deletions));
  let preview = { patch: "", truncated: false };
  const textFiles = files.filter(f => !f.binary);
  if (textFiles.length && maxBytes > 0) {
    // Git normally emits lexical order even when pathspecs are sorted by change size.
    const dir = textFiles.length > 1 ? await mkdtemp(join(tmpdir(), "simflow-diff-")) : undefined;
    try {
      const orderArgs: string[] = [];
      if (dir) {
        const order = join(dir, "order");
        const patterns = textFiles.map(f => f.path).filter(path => !path.includes("\n")).map(path => path.replace(/[\\*?[#]/g, "\\$&"));
        await writeFile(order, patterns.join("\n") + "\n");
        orderArgs.push("-O", order);
      }
      // The unrestricted preview can cover many thousands of files. Exclude only binary entries
      // to avoid putting every changed filename on the command line.
      const paths = opts.filePath
        ? ["--", ...[previousPath.get(opts.filePath), opts.filePath].filter((p): p is string => p !== undefined).map(p => ":(literal)" + p)]
        : [...pathArgs, ...files.filter(f => f.binary).map(f => ":(exclude,literal)" + f.path)];
      preview = await readPatch(opts.worktreePath, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv",
        "--find-renames", ...orderArgs, ...range, ...paths], maxBytes, opts.offset);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
  return {
    fromSha: opts.fromSha, toSha: opts.toSha, files,
    totalAdditions: files.reduce((sum, f) => sum + f.additions, 0),
    totalDeletions: files.reduce((sum, f) => sum + f.deletions, 0),
    ...preview,
  };
}

export async function previewMerge(opts: { repoPath: string; targetSha: string }): Promise<MergePreviewResult> {
  const git = simpleGit(opts.repoPath);
  const [status, targetHeadSha, branchRaw] = await Promise.all([
    git.status(["--untracked-files=all"]),
    git.revparse(["HEAD"]).then((s) => s.trim()),
    git.revparse(["--abbrev-ref", "HEAD"]).then((s) => s.trim()).catch(() => "HEAD"),
  ]);

  const dirtyFiles = [
    ...status.modified,
    ...status.created,
    ...status.deleted,
    ...status.not_added,
    ...status.conflicted,
    ...status.staged,
    ...status.renamed.map((r) => r.to),
  ];
  const uniqueDirty = Array.from(new Set(dirtyFiles));
  const cleanWorktree = uniqueDirty.length === 0;

  // Check if targetSha is already an ancestor of targetHeadSha (use execFileAsync so exit code 1 rejects reliably)
  let alreadyMerged = false;
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", opts.targetSha, targetHeadSha], {
      cwd: opts.repoPath,
    });
    alreadyMerged = true;
  } catch {
    alreadyMerged = false;
  }

  // Dry-run 3-way merge using `git merge-tree --write-tree` without touching working tree or index
  let mergedTree = opts.targetSha;
  let hasConflicts = false;
  let conflictFiles: string[] = [];
  let conflictDetail = "";
  if (!alreadyMerged) {
    try {
      const { stdout } = await execFileAsync("git", ["merge-tree", "--write-tree", targetHeadSha, opts.targetSha], {
        cwd: opts.repoPath,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      });
      mergedTree = stdout.trim();
    } catch (err) {
      hasConflicts = true;
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      const combined = [execErr.stdout, execErr.stderr, execErr.message].filter(Boolean).join("\n");
      conflictDetail = combined.slice(0, 4000);
      const fileSet = new Set<string>();
      // Parse locale-independent stage index lines: `<mode> <oid> <stage>\t<path>`
      for (const match of combined.matchAll(/^\d{6}\s+[a-f0-9]+\s+[123]\t(.+)$/gm)) {
        if (match[1]) fileSet.add(match[1].trim());
      }
      // Also parse CONFLICT (...) lines if present
      for (const match of combined.matchAll(/CONFLICT \([^)]+\): .*? in (.+)$/gm)) {
        if (match[1]) fileSet.add(match[1].trim());
      }
      conflictFiles = Array.from(fileSet);
    }
  }

  const diffSummary = alreadyMerged
    ? { files: [] as DiffFileSummary[] }
    : await getStructuredDiff({
        worktreePath: opts.repoPath,
        fromSha: targetHeadSha,
        toSha: mergedTree,
        maxBytes: 0,
      });

  const canFastForward = targetHeadSha === opts.targetSha ||
    (!hasConflicts && (await git.raw(["merge-base", targetHeadSha, opts.targetSha])).trim() === targetHeadSha);
  return {
    canFastForward,
    cleanWorktree,
    dirtyFiles: uniqueDirty,
    targetBranch: branchRaw,
    targetHeadSha,
    sourceSha: opts.targetSha,
    hasConflicts,
    conflictFiles,
    conflictDetail,
    affectedFiles: diffSummary.files,
    alreadyMerged,
  };
}

export async function mergeToTarget(opts: { repoPath: string; targetSha: string; commitMessage?: string; expectedTargetHeadSha?: string; expectedTargetBranch?: string; fastForwardOnly?: boolean }): Promise<MergeToTargetResult> {
  const preview = await previewMerge({ repoPath: opts.repoPath, targetSha: opts.targetSha });
  if ((opts.expectedTargetHeadSha && opts.expectedTargetHeadSha !== preview.targetHeadSha) ||
      (opts.expectedTargetBranch && opts.expectedTargetBranch !== preview.targetBranch)) {
    throw new Error("目标分支或提交已变化，请重新预检");
  }
  if (!preview.cleanWorktree) {
    throw new Error(`目标仓库存在未提交改动，已中止合并：${preview.dirtyFiles.slice(0, 5).join(", ")}`);
  }
  if (preview.hasConflicts) {
    throw new Error(
      `合并预检发现冲突，请先手动处理冲突：${preview.conflictFiles.join(", ") || preview.conflictDetail}`,
    );
  }
  if (preview.alreadyMerged) {
    return {
      merged: true,
      alreadyMerged: true,
      mergeCommitSha: preview.targetHeadSha,
      targetBranch: preview.targetBranch,
      affectedFiles: [],
    };
  }

  const git = simpleGit(opts.repoPath);
  const args = ["merge", opts.fastForwardOnly ? "--ff-only" : "--no-ff", "--no-edit"];
  if (opts.commitMessage) {
    args.push("-m", opts.commitMessage);
  }
  args.push(opts.targetSha);
  await git.raw(args);
  const mergeCommitSha = (await git.revparse(["HEAD"])).trim();
  return {
    merged: true,
    alreadyMerged: false,
    mergeCommitSha,
    targetBranch: preview.targetBranch,
    affectedFiles: preview.affectedFiles,
  };
}

