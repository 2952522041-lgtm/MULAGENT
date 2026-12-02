export const SCHEMA_VERSION = 12;

const MEETING_SQL = `
CREATE TABLE IF NOT EXISTS meeting_channels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channels_project ON meeting_channels(project_id);
CREATE TABLE IF NOT EXISTS meeting_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES meeting_channels(id) ON DELETE CASCADE,
  request_id TEXT,
  data TEXT NOT NULL,
  UNIQUE (channel_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_messages ON meeting_messages(channel_id, seq);
CREATE TABLE IF NOT EXISTS meeting_dm_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES meeting_channels(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  request_id TEXT,
  data TEXT NOT NULL,
  UNIQUE (project_id, channel_id, member_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_dm_history ON meeting_dm_messages(project_id, channel_id, member_id, seq);
-- SQLite treats NULLs as distinct in a composite UNIQUE constraint.
CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_direct_request ON meeting_dm_messages(project_id, member_id, request_id)
WHERE channel_id IS NULL AND request_id IS NOT NULL;
`;

export const TEAM_PRESETS_SQL = `CREATE TABLE IF NOT EXISTS team_presets (
  name TEXT PRIMARY KEY,
  data TEXT NOT NULL
);`;

export const WORKSPACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_teams (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  dispatch_key TEXT NOT NULL,
  data TEXT NOT NULL,
  UNIQUE (workspace_id, dispatch_key)
);
CREATE TABLE IF NOT EXISTS workspace_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id) ON DELETE CASCADE,
  request_id TEXT,
  delivery TEXT,
  data TEXT NOT NULL,
  UNIQUE (task_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_project ON workspaces(project_id);
CREATE INDEX IF NOT EXISTS idx_workspace_entries_order ON workspace_entries(task_id, seq);
`;

export const INIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
${TEAM_PRESETS_SQL}
${WORKSPACE_SCHEMA_SQL}
${MEETING_SQL}
`;
