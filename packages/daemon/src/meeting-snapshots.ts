import { createHash, randomUUID } from "node:crypto";
import { mkdir, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { WorktreeManager } from "@simflow/worktree";

interface ProjectCache { lock: Promise<unknown>; latest: string; users: Map<string, number> }

export class MeetingSnapshots {
  private readonly root: string;
  private readonly cleanup: Promise<void>;
  private readonly projects = new Map<string, ProjectCache>();

  constructor(private readonly worktrees: WorktreeManager, dataDir: string, private readonly retired: (cwd: string) => void) {
    const parent = join(dataDir, "meeting-snapshots");
    this.root = join(parent, process.pid + "-" + randomUUID());
    this.cleanup = this.reap(parent).catch(error => console.warn("群聊快照回收失败", error));
  }

  private async reap(parent: string) {
    await mkdir(parent, { recursive: true });
    if (!(await lstat(parent)).isDirectory()) throw new Error("群聊快照根目录无效");
    for (const item of await readdir(parent, { withFileTypes: true })) {
      const match = /^(?:(\d+)-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(item.name);
      if (!item.isDirectory() || !match) continue;
      if (match[1]) {
        try { process.kill(Number(match[1]), 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      await this.worktrees.cleanupReadOnlySnapshotAsync(join(parent, item.name));
    }
  }

  private serialize<T>(project: ProjectCache, work: () => Promise<T>) {
    const result = project.lock.then(work);
    project.lock = result.catch(() => {});
    return result;
  }

  async acquire(projectId: string, repo: string) {
    await this.cleanup;
    let cache = this.projects.get(projectId);
    if (!cache) {
      cache = { latest: "", users: new Map(), lock: Promise.resolve() };
      this.projects.set(projectId, cache);
    }
    const project = cache;
    const retireUnused = async () => {
      for (const [cwd, count] of project.users) {
        if (cwd === project.latest || count > 0) continue;
        await this.worktrees.cleanupReadOnlySnapshotAsync(cwd);
        project.users.delete(cwd);
        this.retired(cwd);
      }
    };
    return this.serialize(project, async () => {
      const sha = await this.worktrees.getHeadSha(repo);
      const directory = join(this.root, createHash("sha256").update(projectId).digest("hex"), sha);
      const cwd = await this.worktrees.exportReadOnlySnapshotAsync(repo, sha, directory, { skipDanglingSymlinks: true });
      project.latest = cwd;
      await retireUnused();
      project.users.set(cwd, (project.users.get(cwd) ?? 0) + 1);
      return { cwd, release: () => this.serialize(project, async () => {
        project.users.set(cwd, project.users.get(cwd)! - 1);
        await retireUnused();
      }) };
    });
  }

  async close() {
    await this.cleanup;
    await this.worktrees.cleanupReadOnlySnapshotAsync(this.root);
  }
}
