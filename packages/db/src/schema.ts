/**
 * SQLite WAL Schema matching IMPLEMENTATION_SPEC.md §8 & §8.1 (10 core tables + schema_version)
 */
export const SCHEMA_VERSION = 10;

export const PROJECT_MEETING_SQL = `CREATE TABLE IF NOT EXISTS project_meeting_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT, data TEXT NOT NULL, UNIQUE(project_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_meeting_seq ON project_meeting_messages(project_id, seq);`;

export const WORKSPACE_EVAL_SQL = `CREATE TABLE IF NOT EXISTS workspace_evaluations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_evaluations ON workspace_evaluations(workspace_id);`;

export const WORKSPACE_TURNS_SQL = `CREATE TABLE IF NOT EXISTS workspace_turns (
  task_id TEXT NOT NULL REFERENCES workspace_tasks(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  PRIMARY KEY(task_id, turn_id)
);`;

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

CREATE TABLE IF NOT EXISTS component_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  node_json TEXT NOT NULL
);

-- 1. Registered projects
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  conda_env TEXT,
  default_sim_config TEXT,
  permission_policy TEXT,
  created_at INTEGER NOT NULL
);

-- 2. Workflow runs (equivalent to Codex threads)
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_sha TEXT,
  workflow_json TEXT NOT NULL,
  current_iteration INTEGER NOT NULL DEFAULT 0,
  max_iterations INTEGER NOT NULL DEFAULT 2,
  best_iteration INTEGER,
  best_sim_iteration_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  consensus_version INTEGER NOT NULL DEFAULT 0,
  consensus_md_path TEXT,
  deferred_room_seq_ceiling INTEGER,
  last_terminal_room_seq INTEGER,
  permission_policy TEXT,
  early_stop_pause_json TEXT,
  early_stop_ack_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 3. Per-run agent node session bindings and room sync cursors
CREATE TABLE IF NOT EXISTS node_sessions (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  node_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  external_session_id TEXT,
  last_synced_room_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, node_id)
);

-- 4. Shared group chat messages (monotonic seq per run)
CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, seq)
);

-- 5. Per-node private turn history
CREATE TABLE IF NOT EXISTS agent_turns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  execution_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  external_turn_id TEXT,
  room_seq_from INTEGER,
  room_seq_to INTEGER,
  consensus_version INTEGER,
  prompt_ref TEXT,
  prompt_summary TEXT,
  reasoning_summary TEXT,
  response_text TEXT,
  tool_calls_json TEXT,
  diff_patch TEXT,
  commit_sha TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (run_id, node_id) REFERENCES node_sessions(run_id, node_id)
);

-- 6. MuJoCo simulation iterations & metrics
CREATE TABLE IF NOT EXISTS sim_iterations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  execution_id TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  commit_sha TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  runner_status TEXT NOT NULL,
  report_status TEXT NOT NULL,
  passed INTEGER,
  exploded INTEGER,
  primary_metric_name TEXT,
  primary_metric_value REAL,
  metrics_json TEXT,
  video_path TEXT,
  plots_json TEXT,
  keyframes_json TEXT,
  diagnostics TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, generation, iteration, attempt)
);

-- 7. Durable node executions (idempotent activation_key + generation fencing)
CREATE TABLE IF NOT EXISTS node_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  activation_key TEXT NOT NULL,
  node_id TEXT NOT NULL,
  iteration INTEGER NOT NULL,
  review_attempt INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,
  input_json TEXT NOT NULL,
  result_json TEXT,
  UNIQUE (run_id, activation_key)
);

-- 8. Monotonic run event stream for UI reconnect replay
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

-- 9. Pending approvals and edge breakpoints (atomic single-winner resolution)
CREATE TABLE IF NOT EXISTS pending_decisions (
  id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES node_executions(id),
  kind TEXT NOT NULL,
  request_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  decision_json TEXT,
  UNIQUE (execution_id, request_key)
);

-- 10. Worktree exclusive write-lock leases with monotonic fencing_token
CREATE TABLE IF NOT EXISTS worktree_leases (
  worktree_path TEXT PRIMARY KEY,
  owner_execution_id TEXT REFERENCES node_executions(id),
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER
);

-- 11. Durable parallel join merge slots (OPT-04)
CREATE TABLE IF NOT EXISTS join_slots (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  join_key TEXT NOT NULL,
  source_edge_id TEXT NOT NULL,
  source_execution_id TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  arrived_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, join_key, source_edge_id)
);

CREATE INDEX IF NOT EXISTS idx_room_messages_run_seq ON room_messages(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_node_exec_run_state ON node_executions(run_id, state);
CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_pending_decisions_state ON pending_decisions(state);
CREATE INDEX IF NOT EXISTS idx_agent_turns_run_node ON agent_turns(run_id, node_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_turns_exec ON agent_turns(execution_id);
CREATE INDEX IF NOT EXISTS idx_sim_iterations_run_gen ON sim_iterations(run_id, generation, iteration);
CREATE INDEX IF NOT EXISTS idx_pending_decisions_exec ON pending_decisions(execution_id, state);
CREATE INDEX IF NOT EXISTS idx_join_slots_run_key ON join_slots(run_id, join_key);
${WORKSPACE_SCHEMA_SQL}
${TEAM_PRESETS_SQL}
${WORKSPACE_TURNS_SQL}
${WORKSPACE_EVAL_SQL}
${PROJECT_MEETING_SQL}
`;
