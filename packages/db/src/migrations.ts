import { randomUUID } from "node:crypto";
import { existsSync, linkSync, rmSync } from "node:fs";
import type Database from "better-sqlite3";
import { supportsReadOnlyDiscussion } from "@simflow/protocol";
import { INIT_SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";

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
    // Another daemon opening the same v10 file may already have published the original backup.
    try { linkSync(temp, backupPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { rmSync(temp, { force: true }); }
  return backupPath;
}

function migrateProjectMeetings(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_meeting_messages'").get()) return;
  const projects = db.prepare(`SELECT project_id, min(json_extract(data, '$.time')) AS created, max(json_extract(data, '$.time')) AS updated
    FROM project_meeting_messages GROUP BY project_id`).all() as Array<{ project_id: string; created: number; updated: number }>;
  for (const project of projects) {
    const team = db.prepare("SELECT data FROM workspace_teams WHERE project_id = ?").pluck().get(project.project_id) as string | undefined;
    const memberIds: string[] = team ? JSON.parse(team).members.map((m: { id: string }) => m.id)
      : ["lead", "developer", "architect", "designer", "reviewer"];
    const id = randomUUID();
    const channel = { id, projectId: project.project_id, name: "默认讨论", memberIds, maxRounds: 3,
      createdAt: project.created ?? Date.now(), updatedAt: project.updated ?? Date.now() };
    db.prepare("INSERT INTO meeting_channels (id,project_id,data) VALUES (?,?,?)").run(id, project.project_id, JSON.stringify(channel));
    db.prepare(`INSERT INTO meeting_messages (seq, channel_id, request_id, data)
      SELECT seq, ?, request_id, CASE WHEN json_extract(data, '$.kind') = 'handoff'
        THEN json_set(data, '$.channelId', ?, '$.workspaceMode', 'swarm') ELSE json_set(data, '$.channelId', ?) END
      FROM project_meeting_messages WHERE project_id = ? ORDER BY seq`).run(id, id, id, project.project_id);
  }
}

// Legacy message sequence numbers identify the migrated channel even after a rename.
function repairMigratedChannels(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_meeting_messages'").get()) return;
  const rows = db.prepare(`SELECT c.id, c.data, t.data AS team FROM meeting_channels c
    JOIN workspace_teams t ON t.project_id = c.project_id
    WHERE EXISTS (SELECT 1 FROM meeting_messages m JOIN project_meeting_messages old ON old.seq = m.seq
      WHERE m.channel_id = c.id AND old.project_id = c.project_id)`).all() as { id: string; data: string; team: string }[];
  const update = db.prepare("UPDATE meeting_channels SET data = ? WHERE id = ?");
  for (const row of rows) {
    const channel = JSON.parse(row.data) as { memberIds: string[] };
    const team = JSON.parse(row.team) as { members: { id: string; runtime: string }[] };
    const eligible = new Set(team.members.filter(m => supportsReadOnlyDiscussion(m.runtime)).map(m => m.id));
    const memberIds = channel.memberIds.filter(id => eligible.has(id));
    if (memberIds.length !== channel.memberIds.length) update.run(JSON.stringify({ ...channel, memberIds }), row.id);
  }
}

/**
 * Upgrades retained tables atomically, creating a consistent backup
 * (`<dbPath>.bak.v{N}`) before upgrading an older file-backed database.
 */
export function runSchemaMigrations(db: Database.Database, dbPath: string): { migratedFrom: number | null; backupPath: string | null } {
  const currentVersion = getSchemaVersion(db);
  if (currentVersion > SCHEMA_VERSION) throw new Error(`数据库版本 ${currentVersion} 高于当前支持的版本 ${SCHEMA_VERSION}`);
  if (currentVersion === SCHEMA_VERSION) {
    return { migratedFrom: null, backupPath: null };
  }

  const backupPath = currentVersion ? backupDatabaseBeforeMigration(db, dbPath, currentVersion) : null;
  // Legacy workflow tables remain intact, including their foreign keys.
  // Every supported older schema can create the retained tables directly.
  db.transaction(() => {
    const from = getSchemaVersion(db);
    if (from === SCHEMA_VERSION) return;
    db.exec(INIT_SCHEMA_SQL);
    if (from > 0 && from < 11) migrateProjectMeetings(db);
    if (from > 0) repairMigratedChannels(db);
    db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }).immediate();
  return { migratedFrom: currentVersion || null, backupPath };
}
