import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import type Database from "better-sqlite3";
import { PROJECT_MEETING_SQL, INIT_SCHEMA_SQL, SCHEMA_VERSION, TEAM_PRESETS_SQL, WORKSPACE_EVAL_SQL, WORKSPACE_TURNS_SQL, WORKSPACE_SCHEMA_SQL } from "./schema.js";

export interface SchemaMigration {
  version: number;
  name: string;
  up(db: Database.Database): void;
}

export function ensureColumn(db: Database.Database, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export const MIGRATIONS: SchemaMigration[] = [
  {
    version: 2,
    name: "phase_a_early_stop_and_best_sim_candidate",
    up(db) {
      ensureColumn(db, "workflow_runs", "best_sim_iteration_id", "TEXT");
      ensureColumn(db, "workflow_runs", "early_stop_pause_json", "TEXT");
      ensureColumn(db, "workflow_runs", "early_stop_ack_json", "TEXT");
    },
  },
  {
    version: 3,
    name: "phase_b_run_base_sha",
    up(db) {
      ensureColumn(db, "workflow_runs", "base_sha", "TEXT");
    },
  },
  {
    version: 4,
    name: "phase_b_permissions_join_slots_and_indexes",
    up(db) {
      ensureColumn(db, "projects", "permission_policy", "TEXT");
      ensureColumn(db, "workflow_runs", "permission_policy", "TEXT");
      ensureColumn(db, "workflow_runs", "last_terminal_room_seq", "INTEGER");
      db.exec(`
        CREATE TABLE IF NOT EXISTS join_slots (
          run_id TEXT NOT NULL REFERENCES workflow_runs(id),
          join_key TEXT NOT NULL,
          source_edge_id TEXT NOT NULL,
          source_execution_id TEXT NOT NULL,
          envelope_json TEXT NOT NULL,
          arrived_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, join_key, source_edge_id)
        );
        CREATE INDEX IF NOT EXISTS idx_agent_turns_run_node ON agent_turns(run_id, node_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_agent_turns_exec ON agent_turns(execution_id);
        CREATE INDEX IF NOT EXISTS idx_sim_iterations_run_gen ON sim_iterations(run_id, generation, iteration);
        CREATE INDEX IF NOT EXISTS idx_pending_decisions_exec ON pending_decisions(execution_id, state);
        CREATE INDEX IF NOT EXISTS idx_join_slots_run_key ON join_slots(run_id, join_key);
      `);
    },
  },
  {
    version: 5,
    name: "backfill_terminal_room_cursor",
    up(db) {
      db.exec(`UPDATE workflow_runs SET last_terminal_room_seq = COALESCE((
        SELECT MAX(json_extract(e.payload_json, '$.message.seq')) FROM run_events e
        WHERE e.run_id = workflow_runs.id AND e.kind = 'room_message'
          AND e.seq <= (SELECT MAX(t.seq) FROM run_events t WHERE t.run_id = workflow_runs.id
            AND t.kind IN ('workflow_completed', 'run_awaiting_merge', 'run_exhausted', 'run_merged'))
      ), 0) WHERE last_terminal_room_seq IS NULL AND status IN ('completed','awaiting_merge','exhausted')
        AND EXISTS (SELECT 1 FROM run_events t WHERE t.run_id = workflow_runs.id
          AND t.kind IN ('workflow_completed', 'run_awaiting_merge', 'run_exhausted', 'run_merged'))`);
    },
  },
  { version: 6, name: "agent_workspace", up: db => db.exec(WORKSPACE_SCHEMA_SQL) },
  { version: 7, name: "cross_project_team_presets", up: db => db.exec(TEAM_PRESETS_SQL) },
  { version: 8, name: "workspace_turn_timeline", up: db => db.exec(WORKSPACE_TURNS_SQL) },
  { version: 10, name: "project_meeting_messages", up: db => db.exec(PROJECT_MEETING_SQL) },
  { version: 9, name: "workspace_evaluations", up: db => db.exec(WORKSPACE_EVAL_SQL) },
];

export function getSchemaVersion(db: Database.Database): number {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get()) return 0;
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  const parsed = row ? Number(row.value) : 0;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function backupDatabaseBeforeMigration(db: Database.Database, dbPath: string, fromVersion: number): string | null {
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file:")) return null;
  if (!existsSync(dbPath)) return null;
  const backupPath = `${dbPath}.bak.v${fromVersion}`;
  if (existsSync(backupPath)) return backupPath;
  const temp = backupPath + "." + randomUUID();
  const escaped = temp.replace(/'/g, "''");
  try {
    db.exec(`VACUUM INTO '${escaped}'`);
    renameSync(temp, backupPath);
  } finally { rmSync(temp, { force: true }); }
  return backupPath;
}

/**
 * Runs ordered SQLite schema migrations in transactions, creating a consistent backup
 * (`<dbPath>.bak.v{N}`) before upgrading an older file-backed database.
 */
export function runSchemaMigrations(db: Database.Database, dbPath: string): { migratedFrom: number | null; backupPath: string | null } {
  const currentVersion = getSchemaVersion(db);
  if (currentVersion === 0) {
    db.exec(INIT_SCHEMA_SQL);
    db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    return { migratedFrom: null, backupPath: null };
  }

  if (currentVersion > SCHEMA_VERSION) throw new Error(`数据库版本 ${currentVersion} 高于当前支持的版本 ${SCHEMA_VERSION}`);
  if (currentVersion === SCHEMA_VERSION) {
    return { migratedFrom: null, backupPath: null };
  }

  const pending = MIGRATIONS.filter((m) => m.version > currentVersion && m.version <= SCHEMA_VERSION).sort(
    (a, b) => a.version - b.version,
  );
  if (pending.length !== SCHEMA_VERSION - currentVersion || pending.some((m, i) => m.version !== currentVersion + i + 1)) {
    throw new Error("数据库迁移序列不完整");
  }

  const backupPath = backupDatabaseBeforeMigration(db, dbPath, currentVersion);
  const runTx = db.transaction(() => {
    db.exec(INIT_SCHEMA_SQL);
    for (const migration of pending) {
      migration.up(db);
      db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(migration.version));
    }
  });
  runTx();
  return { migratedFrom: currentVersion, backupPath };
}
