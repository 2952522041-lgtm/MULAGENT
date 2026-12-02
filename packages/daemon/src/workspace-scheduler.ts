import { randomUUID } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import type { SimFlowStore } from "@simflow/db";
import type { Workspace, WorkspaceTask, WorkspaceMember, WorkspaceTaskBrief } from "@simflow/protocol";

export const TERMINAL = new Set<WorkspaceTask["status"]>(["succeeded", "failed", "blocked", "cancelled"]);

export function* scheduleWorkers(tasks: WorkspaceTask[], available: number, running: ReadonlyMap<string, unknown>,
  eligible: (task: WorkspaceTask) => boolean = () => true) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const task of tasks) {
    if (!task.parentId || task.status !== "queued" || running.has(task.id) || !eligible(task)) continue;
    const dependencies = task.brief.dependencies.map(id => byId.get(id)!);
    const blockedBy = dependencies.find(item => item.status !== "succeeded" && TERMINAL.has(item.status));
    if (blockedBy) yield { task, blockedBy };
    else if (available > 0 && dependencies.every(item => item.status === "succeeded")) {
      available--;
      yield { task, blockedBy: undefined };
    }
  }
}

export function newWorkspaceTask(
  workspaceId: string, member: WorkspaceMember, brief: WorkspaceTaskBrief,
  dispatchKey: string, parentId: string | null, reviewOf: string | null = null,
): WorkspaceTask {
  return {
    id: randomUUID(), workspaceId, parentId, dispatchKey, member, brief, status: "queued",
    effectiveModel: null, effectiveEffort: null, sessionId: null, turnId: null, worktreePath: null, inputSha: null, commitSha: null, reviewOf,
    report: null, reason: null, createdAt: Date.now(), startedAt: null, finishedAt: null,
    lastActivityAt: null, activeSince: null, activeMs: 0, reminded: false,
  };
}

export function scopePath(path: string): string {
  const normalized = posix.normalize(path).replace(/\/$/, "");
  if (isAbsolute(path) || normalized === "." || normalized === ".." || normalized.startsWith("../") ||
      normalized === ".git" || normalized.startsWith(".git/") || normalized === ".simflow" || normalized.startsWith(".simflow/") ||
      /[?*\[\]\\\x00-\x1f]/.test(normalized)) {
    throw new Error(`请输入明确的仓库相对路径：${path}`);
  }
  return normalized;
}

export function validateAssignment(tasks: WorkspaceTask[], brief: WorkspaceTaskBrief, member: WorkspaceMember) {
  if (tasks.length >= 128) throw new Error("当前开发任务已达到 128 个子任务");
  const allDependencies = new Set<string>();
  const outstanding = [...brief.dependencies];
  while (outstanding.length) {
    const id = outstanding.pop()!;
    if (allDependencies.has(id)) continue;
    const prerequisite = tasks.find(task => task.id === id);
    if (prerequisite?.withdrawn) throw new Error("依赖已撤回，请选择其他任务");
    if (!prerequisite) throw new Error(`依赖必须是本次派发返回的子任务 ID：${id}`);
    allDependencies.add(id);
    outstanding.push(...prerequisite.brief.dependencies);
  }
  if (member.capability === "write") {
    if (!brief.scope.length) throw new Error("写任务需要明确的仓库相对路径范围");
    const conflict = tasks.find(task => !task.withdrawn && task.member.capability === "write" && !allDependencies.has(task.id) &&
      task.brief.scope.some(path => brief.scope.some(other => path === other || path.startsWith(other + "/") || other.startsWith(path + "/"))));
    if (conflict) throw new Error(`负责范围与「${conflict.brief.title}」重叠，请指定依赖 ${conflict.id} 或重新划分范围`);
  }
}

export function recordDispatch(db: SimFlowStore["workspace"], lead: WorkspaceTask, workspace: Workspace, task: WorkspaceTask): void {
  db.transaction(() => {
    db.saveTask(task);
    db.addEntry({
      taskId: lead.id, kind: "dispatch", relatedTaskId: task.id,
      text: `派给 ${task.member.name} · ${task.brief.title}`,
    });
    db.addEntry({
      taskId: task.id, kind: "lead", relatedTaskId: lead.id,
      text: [task.brief.deliverable, `范围 ${task.brief.scope.join("、") || "只读"}`,
        `共享约定 ${task.brief.interfaces}`, `验收 ${task.brief.acceptance}`].join("\n"),
    });
    if (task.member.capability === "write") {
      db.saveWorkspace({ ...workspace, status: "active", candidate: null, summary: null, updatedAt: Date.now() });
    }
  });
}
