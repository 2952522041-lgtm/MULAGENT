import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { ProjectRow } from "@simflow/protocol";
import { runSchemaMigrations } from "./migrations.js";
import { WorkspaceRepository } from "./repositories/workspace-repo.js";

import { MeetingRepository } from "./repositories/meeting-repo.js";

export type { ProjectRow } from "@simflow/protocol";

export class SimFlowStore {
  readonly db: Database.Database;
  readonly meetings: MeetingRepository;
  readonly workspace: WorkspaceRepository;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    try {
      this.db.pragma("busy_timeout = 5000");
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("foreign_keys = ON");
      runSchemaMigrations(this.db, dbPath);
      this.meetings = new MeetingRepository(this.db);
      this.workspace = new WorkspaceRepository(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  upsertProject(input: { id?: string; name: string; repoPath: string }): ProjectRow {
    return this.db.prepare(`INSERT INTO projects(id, name, repo_path, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_path) DO UPDATE SET name = excluded.name RETURNING id, name, repo_path, created_at`)
      .get(input.id ?? `proj_${randomUUID()}`, input.name, input.repoPath, Date.now()) as ProjectRow;
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT id, name, repo_path, created_at FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  }

  listProjects(): ProjectRow[] {
    return this.db.prepare("SELECT id, name, repo_path, created_at FROM projects ORDER BY created_at DESC, id").all() as ProjectRow[];
  }

  deleteProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }
}
