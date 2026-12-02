import type Database from "better-sqlite3";
import type { Workspace, WorkspaceEntry, WorkspaceTask, WorkspaceTeam } from "@simflow/protocol";

import { WorkspaceSchema, WorkspaceTeamSchema } from "@simflow/protocol";

interface JsonRow { data: string }
type EntryInput = Pick<WorkspaceEntry, "taskId" | "kind" | "text"> &
  Partial<Pick<WorkspaceEntry, "relatedTaskId" | "requestId" | "delivery" | "error" | "tool" | "inlineComment">>;

function decode<T>(row: JsonRow | undefined): T | undefined {
  return row && JSON.parse(row.data) as T;
}

export class WorkspaceRepository {
  constructor(private readonly db: Database.Database) {}

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  teamPresets() {
    const rows = this.db.prepare("SELECT name, data FROM team_presets ORDER BY name").all() as Array<JsonRow & { name: string }>;
    return rows.map(row => ({ name: row.name, ...JSON.parse(row.data) as Pick<WorkspaceTeam, "members" | "concurrency"> }));
  }

  savePreset(name: string, { members, concurrency }: WorkspaceTeam): void {
    this.db.prepare("INSERT INTO team_presets (name, data) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET data = excluded.data")
      .run(name, JSON.stringify({ members, concurrency }));
  }

  team(projectId: string): WorkspaceTeam | undefined {
    const row = this.db.prepare("SELECT data FROM workspace_teams WHERE project_id = ?").get(projectId) as JsonRow | undefined;
    return row && WorkspaceTeamSchema.parse(JSON.parse(row.data));
  }

  saveTeam(projectId: string, team: WorkspaceTeam): void {
    this.db.prepare(`INSERT INTO workspace_teams (project_id, data) VALUES (?, ?)
      ON CONFLICT(project_id) DO UPDATE SET data = excluded.data`).run(projectId, JSON.stringify(team));
  }

  list(projectId: string): Workspace[] {
    const rows = this.db.prepare("SELECT data FROM workspaces WHERE project_id = ? ORDER BY rowid DESC").all(projectId) as JsonRow[];
    return rows.map(row => WorkspaceSchema.parse(JSON.parse(row.data)));
  }

  recoverable(): Workspace[] {
    const rows = this.db.prepare(`SELECT data FROM workspaces
      WHERE status IN ('active','ready','interrupted','failed','cancelled')
         OR (status = 'finished' AND EXISTS (SELECT 1 FROM workspace_tasks t WHERE t.workspace_id = workspaces.id
             AND json_extract(t.data, '$.status') IN ('queued','running','stopping')))
         OR (status = 'merged' AND json_extract(data, '$.worktreePath') IS NOT NULL)
         OR json_extract(data, '$.deletionRequested') = 1`).all() as JsonRow[];
    return rows.map(row => WorkspaceSchema.parse(JSON.parse(row.data)));
  }

  schedulable(projectId: string): string[] {
    const rows = this.db.prepare(`SELECT id FROM workspaces
      WHERE project_id = ? AND (status IN ('active','interrupted','failed') OR
        (status IN ('ready','finished') AND EXISTS (SELECT 1 FROM workspace_tasks t WHERE t.workspace_id = workspaces.id
          AND json_extract(t.data, '$.status') = 'queued'))) ORDER BY rowid`).all(projectId) as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  }

  workspace(id: string): Workspace | undefined {
    const row = this.db.prepare("SELECT data FROM workspaces WHERE id = ?").get(id) as JsonRow | undefined;
    return row && WorkspaceSchema.parse(JSON.parse(row.data));
  }

  saveWorkspace(workspace: Workspace): Workspace {
    this.db.prepare(`INSERT INTO workspaces (id, project_id, status, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data`)
      .run(workspace.id, workspace.projectId, workspace.status, JSON.stringify(workspace));
    return workspace;
  }

  tasks(workspaceId: string): WorkspaceTask[] {
    const rows = this.db.prepare("SELECT data FROM workspace_tasks WHERE workspace_id = ? ORDER BY rowid").all(workspaceId) as JsonRow[];
    return rows.map(row => decode<WorkspaceTask>(row)!);
  }

  task(id: string): WorkspaceTask | undefined {
    return decode(this.db.prepare("SELECT data FROM workspace_tasks WHERE id = ?").get(id) as JsonRow | undefined);
  }

  dispatched(workspaceId: string, key: string): WorkspaceTask | undefined {
    return decode(this.db.prepare("SELECT data FROM workspace_tasks WHERE workspace_id = ? AND dispatch_key = ?")
      .get(workspaceId, key) as JsonRow | undefined);
  }

  saveTask(task: WorkspaceTask): WorkspaceTask {
    this.db.prepare(`INSERT INTO workspace_tasks (id, workspace_id, dispatch_key, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`).run(task.id, task.workspaceId, task.dispatchKey, JSON.stringify(task));
    return task;
  }

  private entry(row: { seq: number; data: string }): WorkspaceEntry {
    return { ...JSON.parse(row.data) as Omit<WorkspaceEntry, "seq">, seq: row.seq };
  }

  entries(taskId: string, afterSeq = 0): WorkspaceEntry[] {
    const rows = this.db.prepare("SELECT seq, data FROM workspace_entries WHERE task_id = ? AND seq > ? ORDER BY seq")
      .all(taskId, afterSeq) as Array<{ seq: number; data: string }>;
    return rows.map(row => this.entry(row));
  }

  board(workspaceId: string, limit: number): WorkspaceEntry[] {
    const rows = this.db.prepare(`SELECT e.seq, e.data FROM workspace_entries e JOIN workspace_tasks t ON t.id = e.task_id
      WHERE t.workspace_id = ? AND json_extract(e.data, '$.kind') IN ('dispatch','report','lead','question','validation','system')
      ORDER BY e.seq DESC LIMIT ?`).all(workspaceId, limit) as Array<{ seq: number; data: string }>;
    return rows.reverse().map(row => this.entry(row));
  }

  pending(taskId: string): WorkspaceEntry[] {
    const rows = this.db.prepare("SELECT seq, data FROM workspace_entries WHERE task_id = ? AND delivery = 'queued' ORDER BY seq")
      .all(taskId) as Array<{ seq: number; data: string }>;
    return rows.map(row => this.entry(row));
  }

  requested(taskId: string, requestId: string): WorkspaceEntry | undefined {
    const row = this.db.prepare("SELECT seq, data FROM workspace_entries WHERE task_id = ? AND request_id = ?")
      .get(taskId, requestId) as { seq: number; data: string } | undefined;
    return row && this.entry(row);
  }

  addEntry(input: EntryInput): WorkspaceEntry {
    const data = {
      relatedTaskId: null, requestId: null, delivery: null, error: null, ...input, time: Date.now(),
    };
    const result = this.db.prepare("INSERT INTO workspace_entries (task_id, request_id, delivery, data) VALUES (?, ?, ?, ?)")
      .run(data.taskId, data.requestId, data.delivery, JSON.stringify(data));
    return { ...data, seq: Number(result.lastInsertRowid) };
  }

  entryDelivery(entry: WorkspaceEntry, delivery: NonNullable<WorkspaceEntry["delivery"]>, error: string | null = null): WorkspaceEntry {
    const updated = { ...entry, delivery, error };
    this.db.prepare("UPDATE workspace_entries SET delivery = ?, data = ? WHERE seq = ?")
      .run(delivery, JSON.stringify(updated), entry.seq);
    return updated;
  }

  failUnconfirmedDelivery(): void {
    const rows = this.db.prepare("SELECT seq, data FROM workspace_entries WHERE delivery = 'sending'").all() as Array<{ seq: number; data: string }>;
    for (const row of rows) this.entryDelivery(this.entry(row), "failed", "后台重启前未收到会话回执，请检查上下文后重新发送。");
  }
}
