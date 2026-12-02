import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "@simflow/worktree";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "simflow-git-"));
  temporary.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "SimFlow Test");
  git("config", "user.email", "simflow@test.invalid");
  return { dir, repo, git, worktrees: new WorktreeManager(join(dir, "trees")) };
}

it("preserves literal UTF-8 rename paths and includes lockfiles in merge impact", async () => {
  const { repo, git, worktrees } = fixture();
  writeFileSync(join(repo, "old.txt"), "same contents\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const file = "控制器 [1].py";
  git("switch", "-qc", "source");
  git("mv", "old.txt", file);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  git("add", ".");
  git("commit", "-qm", "rename and lock");
  const source = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  const diff = await worktrees.getStructuredDiff({ worktreePath: repo, fromSha: base, toSha: source, filePath: file });
  expect(diff.files.map(f => [f.path, f.status])).toEqual([[file, "R"]]);
  expect(diff.patch).toContain("rename from old.txt");
  const capped = await worktrees.getStructuredDiff({ worktreePath: repo, fromSha: base, toSha: source, maxBytes: 25 });
  expect(capped.truncated).toBe(true);
  const preview = await worktrees.previewMerge({ repoPath: repo, targetSha: source });
  expect(preview.affectedFiles.map(f => f.path)).toEqual(expect.arrayContaining([file, "package-lock.json"]));
});

it("resolves internal snapshot symlinks through a symlinked parent and checks dangling targets", async () => {
  const { repo, git, dir, worktrees } = fixture();
  writeFileSync(join(repo, "target.txt"), "hello");
  symlinkSync("target.txt", join(repo, "internal_link"));
  git("add", ".");
  git("commit", "-qm", "internal link");
  const base = join(dir, "real");
  mkdirSync(base);
  const linked = join(dir, "linked");
  symlinkSync(base, linked);
  const tree = join(linked, "snapshot");
  try {
    await worktrees.exportReadOnlySnapshotAsync(repo, git("rev-parse", "HEAD"), tree);
    expect(readFileSync(join(tree, "internal_link"), "utf8")).toBe("hello");
    symlinkSync("missing.txt", join(repo, "dangling_link"));
    git("add", ".");
    git("commit", "-qm", "dangling link");
    await expect(worktrees.exportReadOnlySnapshotAsync(repo, git("rev-parse", "HEAD"),
      join(linked, "dangling"), { skipDanglingSymlinks: false })).rejects.toThrow(/符号链接目标不存在/);
  } finally {
    await worktrees.cleanupReadOnlySnapshotAsync(tree);
  }
});

it("reuses an unchanged live tree and exports only project files", async () => {
  const { repo, git, worktrees } = fixture();
  writeFileSync(join(repo, "example"), "base");
  git("add", "example");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  mkdirSync(join(repo, ".simflow"));
  writeFileSync(join(repo, ".simflow", "session"), "local");
  git("add", ".simflow");
  writeFileSync(join(repo, "example"), "one");
  const first = await worktrees.worktreeTreeSha(repo, true);
  expect(await worktrees.worktreeTreeSha(repo, true)).toBe(first);
  writeFileSync(join(repo, "example"), "two");
  const second = await worktrees.worktreeTreeSha(repo, true);
  expect(second).not.toBe(first);
  const exported = await worktrees.exportWorkspaceTree(repo, "review-export");
  expect(git("rev-parse", exported.sha + "^{tree}")).toBe(second);
  const candidate = await worktrees.commitWorkspaceChanges({ worktreePath: repo, baseSha, message: "review", signal: new AbortController().signal });
  expect(git("rev-parse", candidate.commitSha + "^{tree}")).toBe(second);
  expect(git("ls-tree", "--name-only", second)).toBe("example");
  expect(git("diff", "--cached", "--name-only")).toBe(".simflow/session");
});
