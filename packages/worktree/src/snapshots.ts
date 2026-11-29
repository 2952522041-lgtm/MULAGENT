import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
function chmodRecursiveReadOnly(dir: string, root = realpathSync(dir)): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = realpathSync(full);
      } catch {
        throw new Error(`快照中的符号链接目标不存在或无法解析: ${entry}`);
      }
      const target = relative(root, resolvedTarget);
      if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) {
        throw new Error(`快照中的符号链接指向外部目录: ${entry}`);
      }
      continue;
    }
    if (st.isDirectory()) {
      chmodRecursiveReadOnly(full, root);
    } else {
      chmodSync(full, st.mode & 0o555);
    }
  }
  chmodSync(dir, 0o555);
}

async function chmodRecursiveReadOnlyAsync(dir: string, root?: string, skipDanglingSymlinks = true): Promise<void> {
  const realRoot = root ?? (await realpath(dir));
  const entries = await readdir(dir);
  for (const entry of entries) {
    const full = join(dir, entry);
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = await realpath(full);
      } catch {
        if (skipDanglingSymlinks) {
          await rm(full, { force: true }).catch(() => {});
          continue;
        }
        throw new Error(`快照中的符号链接目标不存在或无法解析: ${entry}`);
      }
      const target = relative(realRoot, resolvedTarget);
      if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) {
        throw new Error(`快照中的符号链接指向外部目录: ${entry}`);
      }
      continue;
    }
    if (st.isDirectory()) {
      await chmodRecursiveReadOnlyAsync(full, realRoot, skipDanglingSymlinks);
    } else {
      await chmod(full, st.mode & 0o555);
    }
  }
  await chmod(dir, 0o555);
}

export async function chmodRecursiveWritableAsync(dir: string): Promise<number> {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return 0;
  await chmod(dir, 0o755);
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) bytes += await chmodRecursiveWritableAsync(full);
    else if (entry.isFile()) bytes += (await lstat(full)).size;
  }
  return bytes;
}

function chmodRecursiveWritable(dir: string): void {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      chmodRecursiveWritable(full);
    }
  }
}

export class SnapshotManager {
  private readonly snapshotInFlight = new Map<string, Promise<string>>();

  /**
   * Exports a frozen commit SHA into a physically read-only snapshot directory (`chmod a-w`) for Reviewer (§3.1).
   */
  exportReadOnlySnapshot(worktreePath: string, commitSha: string, snapshotDir: string): string {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitSha)) throw new Error("快照必须引用完整 Git 提交 SHA");
    const parent = dirname(snapshotDir);
    mkdirSync(parent, { recursive: true });
    const temp = mkdtempSync(join(parent, ".snapshot-"));
    try {
      const tarPath = join(temp, "snapshot.tar");
      const contents = join(temp, "tree");
      mkdirSync(contents);
      execFileSync("git", ["archive", "--format=tar", "--output", tarPath, commitSha], { cwd: worktreePath });
      execFileSync("tar", ["-xf", tarPath, "-C", contents]);
      chmodRecursiveReadOnly(contents);
      // Linux needs write permission on a directory to update its parent during rename.
      chmodSync(contents, 0o755);
      this.cleanupReadOnlySnapshot(snapshotDir);
      renameSync(contents, snapshotDir);
      chmodSync(snapshotDir, 0o555);
      return snapshotDir;
    } finally {
      chmodRecursiveWritable(temp);
      rmSync(temp, { recursive: true, force: true });
    }
  }

  cleanupReadOnlySnapshot(snapshotDir: string): void {
    if (!existsSync(snapshotDir)) return;
    chmodRecursiveWritable(snapshotDir);
    rmSync(snapshotDir, { recursive: true, force: true });
  }

  /**
   * Non-blocking async read-only snapshot export (OPT-10) preventing Daemon event-loop stalls.
   */
  async exportReadOnlySnapshotAsync(
    worktreePath: string,
    commitSha: string,
    snapshotDir: string,
    opts: { skipDanglingSymlinks?: boolean } = {},
  ): Promise<string> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitSha)) {
      throw new Error("快照必须引用完整 Git 提交 SHA");
    }
    const existing = this.snapshotInFlight.get(snapshotDir);
    if (existing) return existing;

    const job = (async () => {
      const cached = await lstat(snapshotDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (cached) {
        if (!cached.isDirectory()) throw new Error("快照缓存路径无效");
        return snapshotDir;
      }
      const parent = dirname(snapshotDir);
      await mkdir(parent, { recursive: true });
      const temp = await mkdtemp(join(parent, ".snapshot-"));
      try {
        const tarPath = join(temp, "snapshot.tar");
        const contents = join(temp, "tree");
        await mkdir(contents);
        await execFileAsync("git", ["archive", "--format=tar", "--output", tarPath, commitSha], { cwd: worktreePath });
        await execFileAsync("tar", ["-xf", tarPath, "-C", contents]);
        await chmodRecursiveReadOnlyAsync(contents, undefined, opts.skipDanglingSymlinks ?? true);
        await chmod(contents, 0o755);
        await this.cleanupReadOnlySnapshotAsync(snapshotDir);
        await rename(contents, snapshotDir);
        await chmod(snapshotDir, 0o555);
        return snapshotDir;
      } finally {
        await chmodRecursiveWritableAsync(temp);
        await rm(temp, { recursive: true, force: true });
      }
    })();

    this.snapshotInFlight.set(snapshotDir, job);
    try {
      return await job;
    } finally {
      if (this.snapshotInFlight.get(snapshotDir) === job) {
        this.snapshotInFlight.delete(snapshotDir);
      }
    }
  }

  async cleanupReadOnlySnapshotAsync(snapshotDir: string): Promise<number> {
    if (!existsSync(snapshotDir)) return 0;
    const bytes = await chmodRecursiveWritableAsync(snapshotDir);
    await rm(snapshotDir, { recursive: true, force: true });
    return bytes;
  }
}
